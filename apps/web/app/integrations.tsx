'use client';
import { useEffect, useState } from 'react';

type Connection = {
  id: string;
  store_id: string;
  store_name: string;
  provider: string;
  status: string;
  last_synced_at: string | null;
  history_access?: string | null;
  pending_jobs?: number;
  failed_jobs?: number;
  failed_job_id?: string | null;
  quarantined_rows?: number;
  privacy_exports?: { id: string; expiresAt: string }[];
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
  connected: 'Authorized',
  syncing: 'Syncing',
  error: 'Needs attention',
  paused: 'Paused',
  not_connected: 'Not connected',
};
export default function Integrations({
  tenant,
  signedIn,
  stores,
  canManage,
  csrfToken,
}: {
  tenant: string;
  signedIn: boolean;
  stores: { id: string; name: string }[];
  canManage: boolean;
  csrfToken: string;
}) {
  const [connections, setConnections] = useState<Connection[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [shopifyAvailable, setShopifyAvailable] = useState(false);
  const [authorizing, setAuthorizing] = useState(false);
  const [authorizationError, setAuthorizationError] = useState('');
  const [retryingJob, setRetryingJob] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    setShopifyAvailable(false);
    if (signedIn) {
      fetch('/api/shopify/configuration', { signal: controller.signal })
        .then(async (response) => {
          if (!response.ok) return;
          const configuration = await response.json();
          if (!controller.signal.aborted) setShopifyAvailable(configuration.available === true);
        })
        .catch(() => {});
    }
    return () => controller.abort();
  }, [signedIn, refresh]);
  useEffect(() => {
    const controller = new AbortController();
    setConnections([]);
    setAuthorizationError('');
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
  async function retry(job: string) {
    setRetryingJob(job);
    setAuthorizationError('');
    try {
      const response = await fetch('/api/tenants/' + tenant + '/shopify/jobs/' + job + '/retry', {
        method: 'POST',
        headers: { 'x-csrf-token': csrfToken },
      });
      if (!response.ok)
        throw new Error('The task could not be retried. Please refresh and try again.');
      setRefresh((current) => current + 1);
    } catch (failure) {
      setAuthorizationError(failure instanceof Error ? failure.message : 'Please try again.');
    } finally {
      setRetryingJob(null);
    }
  }
  async function authorize(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setAuthorizationError('');
    setAuthorizing(true);
    const form = new FormData(event.currentTarget);
    try {
      const response = await fetch(
        '/api/tenants/' + tenant + '/stores/' + form.get('store') + '/shopify/authorize',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-csrf-token': csrfToken },
          body: JSON.stringify({ shop: form.get('shop') }),
        },
      );
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? 'Shopify authorization could not start.');
      window.location.assign(result.url);
    } catch (e) {
      setAuthorizationError(e instanceof Error ? e.message : 'Please try again.');
      setAuthorizing(false);
    }
  }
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
      {authorizationError && <p role="alert">{authorizationError}</p>}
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
                  {!!connection.pending_jobs && (
                    <small>{connection.pending_jobs} tasks queued or running.</small>
                  )}
                  {!!connection.quarantined_rows && (
                    <small>{connection.quarantined_rows} import records need review.</small>
                  )}
                  {!!connection.failed_jobs && canManage && connection.failed_job_id && (
                    <button
                      className="button"
                      type="button"
                      disabled={retryingJob !== null}
                      onClick={() => retry(connection.failed_job_id!)}
                    >
                      {retryingJob === connection.failed_job_id
                        ? 'Retrying…'
                        : 'Retry last failed task'}
                    </button>
                  )}
                  {canManage &&
                    connection.privacy_exports?.map((item) => (
                      <a
                        key={item.id}
                        className="text-link"
                        href={'/api/tenants/' + tenant + '/shopify/privacy/' + item.id}
                      >
                        Download requested customer data
                      </a>
                    ))}
                  {connection.history_access === 'last_60_days' && (
                    <small>
                      Order history is limited to 60 days. Older orders require approved
                      read_all_orders access.
                    </small>
                  )}
                </div>
              ))}
              {provider.id === 'shopify' && shopifyAvailable && canManage && stores.length > 0 && (
                <form className="connection-form" onSubmit={authorize}>
                  <label>
                    Store
                    <select name="store" required disabled={authorizing}>
                      {stores.map((store) => (
                        <option key={store.id} value={store.id}>
                          {store.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Shopify store domain
                    <input
                      name="shop"
                      type="text"
                      required
                      maxLength={80}
                      placeholder="your-store.myshopify.com"
                      disabled={authorizing}
                    />
                  </label>
                  <button className="button primary" disabled={authorizing}>
                    {authorizing ? 'Opening Shopify…' : 'Authorize Shopify'}
                  </button>
                </form>
              )}
              <details>
                <summary>Connection setup</summary>
                <p>
                  {provider.id === 'shopify' && shopifyAvailable
                    ? 'An organization owner or admin can authorize Shopify after adding a store.'
                    : 'The platform administrator must finish the secure connection setup before customers can authorize access.'}
                </p>
              </details>
            </article>
          );
        })}
      </div>
    </section>
  );
}
