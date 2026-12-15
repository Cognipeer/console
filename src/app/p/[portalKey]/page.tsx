import { END_USER_UNAVAILABLE_MESSAGE } from '@/lib/license/packageMessages';

/**
 * Community stub. The enterprise overlay replaces this page with the real
 * portal chat; here the route only exists so a shared /p/<key> link lands on an
 * explanation instead of a bare 404. Kept free of enterprise imports.
 *
 * Read by end users, who never use the console: whom to ask, no console link.
 */
export default function PortalUnavailablePage() {
  return (
    <div
      style={{
        alignItems: 'center',
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
        justifyContent: 'center',
        minHeight: '100vh',
        padding: 32,
        textAlign: 'center',
      }}
    >
      <h2 style={{ margin: 0 }}>This portal isn&apos;t available</h2>
      <p style={{ maxWidth: 480, opacity: 0.75 }}>{END_USER_UNAVAILABLE_MESSAGE}</p>
    </div>
  );
}
