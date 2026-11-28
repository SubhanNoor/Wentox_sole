// Service layer for "Restore from Backup File" (Settings → Backup). Per the user, 2026-11-29: the
// client is moving Wentox from a laptop to a desktop and the database has to move with it — this
// replaces the hand-typed sqlcmd RESTORE with one button. No repository file: like
// backup.service.js and systemReset.service.js this is server-admin BACKUP/RESTORE, not table CRUD.
//
// Two calls, so nothing is replaced until the admin has seen what the file holds:
//   1. stageFile(path)  — copies the chosen .bak into the backup folder and reads its header.
//   2. restoreStaged()  — replaces the live database with the staged file.
//
// Safety, in order:
//   - The chosen file is COPIED into the live-backup folder first. SQL Server reads it, not
//     Wentox, and it runs as its own service account, which usually cannot read the user's
//     Desktop/Downloads (the same "Operating system error 5" the external backup hit).
//   - The current database is backed up to <backup folder>/<db>_before_restore.bak before it is
//     touched. If the restore, the post-restore checks or the migrations fail, that copy is put
//     back automatically — a failed restore never leaves the PC without its data.
//   - The database is taken OFFLINE (not SINGLE_USER) for the restore: the app's heartbeat or a
//     click on another window could otherwise reconnect and take the single slot between the
//     ALTER and the RESTORE. Nothing can connect to an offline database.
//   - A file made by a newer SQL Server, a file that is not a Wentox database, or a database
//     carrying migrations this version of Wentox doesn't know (made by a newer Wentox) is refused.
const fs = require('fs');
const path = require('path');
const sql = require('mssql');
const config = require('../config');
const appConfig = require('../config/appConfig');
const { closePool, ensureConnected, startHeartbeat, stopHeartbeat } = require('../db/pool');
const migrate = require('../db/migrate');
const backupService = require('./backup.service');
const authService = require('./auth.service');
const ApiError = require('../errors/ApiError');

// A full BACKUP or RESTORE of a few hundred MB can run for minutes; the app pool's 60s request
// timeout would abandon it half-way.
const LONG_TIMEOUT_MS = 30 * 60 * 1000;

let staged = null; // { path, info } — the one file waiting to be restored
let restoreInFlight = false;

function escapeIdentifier(name) {
  return name.replace(/]/g, ']]');
}

// Single quotes doubled — MOVE targets can't be parameters inside RESTORE's WITH list.
function quoteLiteral(text) {
  return `N'${String(text).replace(/'/g, "''")}'`;
}

function workFolder() {
  const folder = appConfig.getBackupDbFolder();
  if (!folder) {
    throw ApiError.conflict('Backup folder not configured — reinstall or set it in Settings', 'BACKUP_NOT_CONFIGURED');
  }
  fs.mkdirSync(folder, { recursive: true });
  return folder;
}

const incomingPath = (folder) => path.join(folder, `${config.db.database}_restore_incoming.bak`);
const safetyPath = (folder) => path.join(folder, `${config.db.database}_before_restore.bak`);

async function openMaster() {
  return new sql.ConnectionPool({ ...config.db, database: 'master', requestTimeout: LONG_TIMEOUT_MS }).connect();
}

// SQL Server's own text is the useful part of a failed RESTORE ("The database was backed up on a
// server running version …", "… is not a valid backup"), so it is kept rather than flattened.
function readable(err, fallback) {
  if (err instanceof ApiError) return err;
  // A failed BACKUP/RESTORE ends with a generic "… is terminating abnormally"; the reason is the
  // error SQL Server raised just before it.
  const first = err && Array.isArray(err.precedingErrors) && err.precedingErrors.length ? err.precedingErrors[0] : err;
  const detail = first && first.message ? first.message.split('\n')[0] : '';
  return ApiError.conflict(detail ? `${fallback}: ${detail}` : fallback, 'RESTORE_FAILED');
}

// BackupFinishDate is the source PC's local clock time, but the driver reads every DATETIME as UTC.
// Rebuilt without a zone so the screen shows the time exactly as it was on that PC.
function localStamp(d) {
  if (!(d instanceof Date)) return d;
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

// Reads what is inside a .bak and refuses anything that can't be a Wentox database.
async function inspect(master, bakPath) {
  let header;
  let files;
  try {
    header = (await master.request().input('p', sql.NVarChar, bakPath).query('RESTORE HEADERONLY FROM DISK = @p')).recordset;
    files = (await master.request().input('p', sql.NVarChar, bakPath).query('RESTORE FILELISTONLY FROM DISK = @p')).recordset;
  } catch (err) {
    throw readable(err, 'This file is not a SQL Server backup, or it is damaged');
  }
  if (!header.length) throw ApiError.badRequest('This backup file is empty.');
  // A .bak can hold several backup sets; WITH INIT/FORMAT (both Wentox backups) leaves exactly one.
  // With more, RESTORE would take FILE = 1, so describe that one.
  const set = header[0];
  if (Number(set.BackupType) !== 1) {
    throw ApiError.badRequest('This is not a full database backup.');
  }
  const data = files.filter((f) => f.Type === 'D');
  const logs = files.filter((f) => f.Type === 'L');
  if (data.length !== 1 || logs.length !== 1 || files.length !== 2) {
    throw ApiError.badRequest('This backup is not a Wentox database (unexpected file layout).');
  }

  // A backup can never be restored onto an OLDER SQL Server. Caught here so the admin is told
  // before anything is touched, rather than after the current database was taken offline.
  const here = await master.request().query("SELECT CAST(DATABASEPROPERTYEX('master', 'Version') AS INT) AS v");
  if (Number(set.DatabaseVersion) > Number(here.recordset[0].v)) {
    throw ApiError.badRequest('This backup was made by a newer version of SQL Server than the one on this PC, so it cannot be restored here.');
  }

  return {
    database_name: set.DatabaseName,
    machine_name: set.MachineName,
    taken_at: localStamp(set.BackupFinishDate),
    size_bytes: Number(set.BackupSize) || null,
    files: { data: data[0].LogicalName, log: logs[0].LogicalName },
  };
}

// Step 1. Copies the chosen file next to the live backup and reads its header for the admin to
// check. Replaces any earlier staged file.
async function stageFile(sourcePath) {
  if (restoreInFlight) throw ApiError.conflict('A restore is already running.', 'RESTORE_RUNNING');
  if (!sourcePath || !fs.existsSync(sourcePath)) throw ApiError.badRequest('Backup file not found.');
  const folder = workFolder();
  const dest = incomingPath(folder);
  staged = null;
  try {
    if (path.resolve(sourcePath) !== path.resolve(dest)) await fs.promises.rm(dest, { force: true });
    await fs.promises.copyFile(sourcePath, dest);
  } catch (err) {
    throw readable(err, `Could not copy the backup file into ${folder}`);
  }

  const master = await openMaster();
  try {
    const info = await inspect(master, dest);
    staged = { path: dest, info, file_name: path.basename(sourcePath) };
    const { files: _files, ...shown } = info; // logical file names are for the RESTORE only
    return { file_name: staged.file_name, ...shown };
  } catch (err) {
    fs.unlink(dest, () => {});
    throw err;
  } finally {
    await master.close();
  }
}

function clearStaged() {
  if (staged) fs.unlink(staged.path, () => {});
  staged = null;
}

// Where the CURRENT database's files live, so the restored one lands in exactly the same place
// whatever paths the source PC used.
async function currentFileTargets(master) {
  const r = await master.request()
    .input('name', sql.NVarChar, config.db.database)
    .query(`SELECT type_desc, physical_name FROM sys.master_files WHERE database_id = DB_ID(@name)`);
  const dataFile = r.recordset.find((f) => f.type_desc === 'ROWS');
  const logFile = r.recordset.find((f) => f.type_desc === 'LOG');
  if (dataFile && logFile) return { data: dataFile.physical_name, log: logFile.physical_name };

  // No current database (should not happen once installed) — the instance's default folders.
  const d = await master.request().query(`SELECT CAST(SERVERPROPERTY('InstanceDefaultDataPath') AS NVARCHAR(4000)) AS dataPath,
    CAST(SERVERPROPERTY('InstanceDefaultLogPath') AS NVARCHAR(4000)) AS logPath`);
  const { dataPath, logPath } = d.recordset[0];
  return {
    data: path.join(dataPath, `${config.db.database}.mdf`),
    log: path.join(logPath || dataPath, `${config.db.database}_log.ldf`),
  };
}

async function restoreFrom(master, bakPath, logicalFiles, targets) {
  const db = escapeIdentifier(config.db.database);
  await master.request()
    .input('name', sql.NVarChar, config.db.database)
    .query(`IF DB_ID(@name) IS NOT NULL ALTER DATABASE [${db}] SET OFFLINE WITH ROLLBACK IMMEDIATE`);
  await master.request()
    .input('p', sql.NVarChar, bakPath)
    .query(`RESTORE DATABASE [${db}] FROM DISK = @p WITH REPLACE, RECOVERY,
      MOVE ${quoteLiteral(logicalFiles.data)} TO ${quoteLiteral(targets.data)},
      MOVE ${quoteLiteral(logicalFiles.log)} TO ${quoteLiteral(targets.log)}`);
  // A backup taken while the source was SINGLE_USER/RESTRICTED comes back that way.
  await master.request().query(`ALTER DATABASE [${db}] SET MULTI_USER`);
}

// After the restore: is this really a Wentox database, and not one from a newer Wentox?
async function checkRestored() {
  const pool = await new sql.ConnectionPool(config.db).connect();
  try {
    const t = await pool.request().query(`SELECT OBJECT_ID('dbo.schema_migrations') AS m, OBJECT_ID('dbo.users') AS u,
      OBJECT_ID('dbo.ledger_entries') AS l`);
    const row = t.recordset[0];
    if (!row.m || !row.u || !row.l) {
      throw ApiError.badRequest('This backup is not a Wentox database.');
    }
    const applied = (await pool.request().query('SELECT filename FROM dbo.schema_migrations')).recordset.map((r) => r.filename);
    const dir = path.join(__dirname, '..', 'db', 'migrations');
    const known = new Set(['schema.sql', ...fs.readdirSync(dir).filter((f) => f.endsWith('.sql'))]);
    const unknown = applied.filter((f) => !known.has(f));
    if (unknown.length) {
      throw ApiError.badRequest('This backup was made by a newer version of Wentox. Update Wentox on this PC first, then restore again.');
    }
  } finally {
    await pool.close();
  }
}

// Step 2. Replaces the live database with the staged file. `password` re-verifies the calling
// admin, as Reset Database does — the ipc layer has already required an ADMIN session.
async function restoreStaged(userId, password) {
  if (restoreInFlight) throw ApiError.conflict('A restore is already running.', 'RESTORE_RUNNING');
  if (!staged || !fs.existsSync(staged.path)) {
    staged = null;
    throw ApiError.badRequest('Choose a backup file first.');
  }
  await authService.verifyPassword(userId, password);

  restoreInFlight = true;
  const folder = workFolder();
  const safety = safetyPath(folder);
  stopHeartbeat();
  await backupService.suspend(); // no mirror sync may run against a database that is offline
  let master;
  try {
    master = await openMaster();
    const targets = await currentFileTargets(master);

    // Safety copy of what is here now. If this fails, nothing has been touched yet.
    let safetyFiles = null;
    const exists = await master.request().input('name', sql.NVarChar, config.db.database).query('SELECT DB_ID(@name) AS id');
    if (exists.recordset[0].id) {
      try {
        await master.request()
          .input('p', sql.NVarChar, safety)
          .query(`BACKUP DATABASE [${escapeIdentifier(config.db.database)}] TO DISK = @p WITH INIT, FORMAT, CHECKSUM`);
        safetyFiles = (await inspect(master, safety)).files;
      } catch (err) {
        throw readable(err, 'Could not back up the current database before restoring, so nothing was changed');
      }
    }

    await closePool(); // the app's own connections, before the database goes offline

    try {
      await restoreFrom(master, staged.path, staged.info.files, targets);
      await checkRestored();
      await migrate(); // brings a backup from an older Wentox up to this version's schema
    } catch (err) {
      console.error('Restore failed — putting the previous database back:', err);
      if (safetyFiles) {
        try {
          await restoreFrom(master, safety, safetyFiles, targets);
        } catch (rollbackErr) {
          console.error('Putting the previous database back ALSO failed:', rollbackErr);
          throw ApiError.conflict(
            `The restore failed and the previous database could not be put back automatically. Its copy is saved at ${safety} — do not delete it.`,
            'RESTORE_ROLLBACK_FAILED',
          );
        }
      }
      throw readable(err, 'The restore failed and the previous database was put back');
    }

    clearStaged();
    return { ok: true, safety_backup: safetyFiles ? safety : null };
  } finally {
    if (master) await master.close().catch(() => {});
    restoreInFlight = false;
    try {
      await ensureConnected();
    } catch (err) {
      console.error('Restore: reconnecting afterwards failed:', err.message);
    }
    startHeartbeat();
    backupService.resume();
    // Bring the live mirror in line with what is now in the main database. Not awaited and not
    // fatal: the periodic sync retries on its own.
    backupService.sync().catch((err) => console.error('Restore: mirror sync failed:', err.message));
  }
}

module.exports = { stageFile, restoreStaged, clearStaged };
