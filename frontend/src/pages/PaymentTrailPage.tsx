import AppLayout from '@/components/AppLayout';
import { TrailSummaryContent } from '@/pages/TrailReports';

// Payment Trail's summary — now one of the four Receipts and Payment Trail screens (TrailReports.tsx).
export function PaymentTrailContent() {
  return <TrailSummaryContent kind="payment" />;
}

export default function PaymentTrailPage() {
  return (
    <AppLayout pageTitle="Payment Trail">
      <PaymentTrailContent />
    </AppLayout>
  );
}
