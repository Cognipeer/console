'use client';

import { Suspense } from 'react';
import { useParams } from 'next/navigation';
import OAuthAppDetail from '@/components/oauth-apps/OAuthAppDetail';

export default function OAuthAppPage() {
  const params = useParams<{ id: string }>();
  // useSearchParams (the sign-in outcome) needs a Suspense boundary in a statically rendered route.
  return (
    <Suspense fallback={null}>
      <OAuthAppDetail id={String(params?.id ?? '')} />
    </Suspense>
  );
}
