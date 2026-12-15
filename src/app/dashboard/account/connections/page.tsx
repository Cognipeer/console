'use client';

import { Suspense } from 'react';
import McpMyConnections from '@/components/mcp/McpMyConnections';

/**
 * "Connected accounts": every signed-in person's own MCP connections (servers that work with each person's account).
 * Reached from "My account", from a "connect your account" link, and where a sign-in comes back to.
 */
export default function AccountConnectionsPage() {
  return (
    <Suspense fallback={null}>
      <McpMyConnections />
    </Suspense>
  );
}
