import type { Metadata } from 'next';
import './globals.css';
export const metadata: Metadata = {
  title: 'Commerce Hub · Your business, in view',
  description: 'A shared foundation for your stores, commerce data, and business decisions.',
};
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
