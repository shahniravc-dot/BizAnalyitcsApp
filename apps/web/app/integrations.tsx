'use client';
import { useEffect, useState } from 'react';

type Connection = {
  id: string;
  store_id: string;
  store_name: string;
  provider: string;
  status: string;
  last_synced_at: string | null;
};
const providers = [
  { id: 'shopify', name: 'Shopify', description: 'Orders, products, inventory and customers.' },
  {
    id: 'google_ads',
    name: 'Google Ads',
    description: 'Advertising spend and campaign performance.',
  },
  {
    id: 'meta_ads',
    name: 'Meta Ads',
    description: 'Facebook and Instagram advertising performance.',
  },
];
const labels: Record<string, string> = {
  connected: 'Connected',
  syncing: 'Syncing',
  error: 'Needs attention',
  paused: 'Paused',
  not_connected: 'Not connected',
};
export default function Integrations({ tenant, signedIn }: { tenant: string; signedIn: boolean }) {
  const [connections, setConnections] = useState<Connection[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setConnections([]);
    setError('');
    if (!tenant) {
      setLoading(false);
      return;
    }
    setLoading(true);
    fetch(`/api/tenants/${tenant}/integrations`, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok)
          throw new Error('Connection status could not be loaded. Please try again.');
        return response.json();
      })
      .then((data) => setConnections(data.connections))
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [tenant, refresh]);
  return (
    <section id="integrations" className="stores-section">
      <div className="section-heading">
        <div>
          <h2>Integrations</h2>
          <p>Your sales and marketing connections, in one place.</p>
        </div>
        {tenant && (
          <button className="button" disabled={loading} onClick={() => setRefresh((n) => n + 1)}>
            Refresh status
          </button>
        )}
      </div>
      {!signedIn && <p>Sign in to view your organization's connections.</p>}
      {signedIn && !tenant && <p>Create or select an organization to manage connections.</p>}
      {error && <p role="alert">{error}</p>}
      <div className="integration-grid">
        {providers.map((provider) => {
          const records = connections.filter((connection) => connection.provider === provider.id);
          return (
            <article className="integration-card" key={provider.id}>
              <h3>{provider.name}</h3>
              <p>{provider.description}</p>
              <span className="integration-status">
                {loading
                  ? 'Checking status…'
                  : error
                    ? 'Status unavailable'
                    : !tenant
                      ? 'Sign-in required'
                      : records.length
                        ? `${records.length} connection${records.length === 1 ? '' : 's'}`
                        : 'Not connected'}
              </span>
              {records.map((connection) => (
                <div className="integration-record" key={connection.id}>
                  <strong>{connection.store_name}</strong>
                  <span>{labels[connection.status] ?? 'Status unavailable'}</span>
                  <small>
                    Last successful sync:{' '}
                    {connection.last_synced_at
                      ? new Date(connection.last_synced_at).toLocaleString()
                      : 'Not yet synced'}
                  </small>
                </div>
              ))}
              <details>
                <summary>Connection setup</summary>
                <p>
                  This provider is not enabled on this installation yet. The platform administrator
                  must finish the secure connection setup before customers can authorize access.
                  Your provider password will never be requested here.
                </p>
              </details>
            </article>
          );
        })}
      </div>
    </section>
  );
}
