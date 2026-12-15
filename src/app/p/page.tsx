import { END_USER_UNAVAILABLE_MESSAGE } from '@/lib/license/packageMessages';

/**
 * Community stub for the portal chooser. The enterprise overlay replaces this page
 * with the list of portals open to the signed-in person; here it only explains why
 * there is nothing to choose from. Kept free of enterprise imports.
 *
 * Read by end users, who never use the console: whom to ask, no console link.
 */
export default function PortalIndexUnavailablePage() {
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
      <h2 style={{ margin: 0 }}>There are no portals here</h2>
      <p style={{ maxWidth: 480, opacity: 0.75 }}>{END_USER_UNAVAILABLE_MESSAGE}</p>
    </div>
  );
}
