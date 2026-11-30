'use client';
import { useEffect, useState, useRef } from 'react';
import Integrations from './integrations';
import {
  ArrowUpRight,
  ArrowRight,
  Plus,
  Layers3,
  LayoutGrid,
  Store as StoreIcon,
  PlugZap,
  ChartNoAxesCombined,
  Sparkles,
  Settings2,
  ChevronDown,
  Check,
  LogOut,
  ShieldCheck,
  Palette,
  Globe2,
  Search,
  X,
  LoaderCircle,
} from 'lucide-react';

type Membership = { tenant_id: string; name: string; role: string };
type Me = {
  user: { id: string; name: string; email: string };
  csrfToken: string;
  memberships: Membership[];
};
type Store = {
  id: string;
  tenant_id: string;
  name: string;
  vertical: string;
  timezone: string;
  currency: string;
};
const verticals = [
  ['home-art', 'Home Decor & Art'],
  ['fashion', 'Clothing & Fashion'],
  ['beauty', 'Beauty & Wellness'],
  ['food', 'Food & Drink'],
  ['jewelry', 'Jewelry & Accessories'],
];
const illustrationColors = ['#eee5d8', '#e2e9e0', '#efdfd9', '#e8e5ef', '#e5e9ed'];
async function api<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body != null) headers.set('Content-Type', 'application/json');
  const response = await fetch(`/api${path}`, {
    ...options,
    credentials: 'same-origin',
    headers,
  });
  const data = await response.json().catch(() => ({ error: 'The service is not available yet.' }));
  if (!response.ok)
    throw Object.assign(
      new Error(
        data.issues?.length
          ? data.issues
              .map(
                (issue: { field: string; message: string }) => `${issue.field}: ${issue.message}`,
              )
              .join('; ')
          : (data.error ?? 'Request failed'),
      ),
      { status: response.status },
    );
  return data;
}
export default function Home() {
  const [me, setMe] = useState<Me | null>(null),
    [loading, setLoading] = useState(true),
    [offline, setOffline] = useState(false);
  const [tenant, setTenant] = useState(''),
    [stores, setStores] = useState<Store[]>([]),
    [storeLoading, setStoreLoading] = useState(false);
  const [modal, setModal] = useState<'store' | 'tenant' | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const [query, setQuery] = useState(''),
    [notice, setNotice] = useState('');
  const dialogRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!modal) return;
    const previous = document.activeElement as HTMLElement | null;
    const panel = dialogRef.current;
    const priorOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    panel?.querySelector<HTMLInputElement>('input')?.focus();
    const trap = (event: KeyboardEvent) => {
      if (event.key !== 'Tab') return;
      const elements = panel?.querySelectorAll<HTMLElement>(
        'button:not(:disabled), input, select, a[href]',
      );
      if (!elements?.length) return;
      const first = elements[0],
        last = elements[elements.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    };
    document.addEventListener('keydown', trap);
    return () => {
      document.removeEventListener('keydown', trap);
      document.body.style.overflow = priorOverflow;
      previous?.focus();
    };
  }, [modal]);
  const membership = me?.memberships.find((m) => m.tenant_id === tenant);
  const manage = membership?.role === 'owner' || membership?.role === 'admin';
  async function refreshMe() {
    const user = await api<Me>('/me');
    setMe(user);
    setTenant((current) =>
      user.memberships.some((m) => m.tenant_id === current)
        ? current
        : (user.memberships[0]?.tenant_id ?? ''),
    );
    return user;
  }
  useEffect(() => {
    refreshMe()
      .catch(async (e) => {
        if (e.status !== 401) setOffline(true);
        else await api('/health/ready').catch(() => setOffline(true));
      })
      .finally(() => setLoading(false));
  }, []);
  useEffect(() => {
    let active = true;
    setStores([]);
    setError('');
    if (!tenant) {
      setStoreLoading(false);
      return;
    }
    setStoreLoading(true);
    api<{ stores: Store[] }>(`/tenants/${tenant}/stores`)
      .then((data) => {
        if (active) setStores(data.stores);
      })
      .catch((e) => {
        if (active) setError(e.message);
      })
      .finally(() => {
        if (active) setStoreLoading(false);
      });
    return () => {
      active = false;
    };
  }, [tenant]);
  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!me) return;
    setBusy(true);
    setError('');
    const data = new FormData(event.currentTarget);
    try {
      if (modal === 'tenant') {
        const created = await api<{ id: string }>('/tenants', {
          method: 'POST',
          headers: { 'x-csrf-token': me.csrfToken },
          body: JSON.stringify({ name: data.get('name') }),
        });
        await refreshMe();
        setTenant(created.id);
        setNotice('Your organization is ready. Add your first store.');
      } else {
        const result = await api<{ store: Store }>(`/tenants/${tenant}/stores`, {
          method: 'POST',
          headers: { 'x-csrf-token': me.csrfToken },
          body: JSON.stringify(Object.fromEntries(data)),
        });
        setStores((current) => [...current, result.store]);
        setNotice(`${result.store.name} has been added.`);
      }
      setModal(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Please try again.');
    } finally {
      setBusy(false);
    }
  }
  async function logout() {
    if (!me) return;
    try {
      await api('/auth/logout', { method: 'POST', headers: { 'x-csrf-token': me.csrfToken } });
      setMe(null);
      setStores([]);
      setTenant('');
    } catch (e) {
      setError((e as Error).message);
    }
  }
  return (
    <div className="app-shell">
      <aside className="sidebar">
        <a className="brand" href="/" aria-label="Commerce Hub home">
          <span className="brand-icon">
            <Layers3 size={23} />
          </span>
          <span>
            commerce<span className="brand-light">hub</span>
          </span>
        </a>
        <div className="workspace-label">WORKSPACE</div>
        {me && me.memberships.length > 0 ? (
          <label className="org-switch">
            <span className="org-avatar">{membership?.name[0] ?? 'O'}</span>
            <select
              aria-label="Organization"
              value={tenant}
              onChange={(e) => setTenant(e.target.value)}
            >
              {me.memberships.map((m) => (
                <option key={m.tenant_id} value={m.tenant_id}>
                  {m.name}
                </option>
              ))}
            </select>
            <ChevronDown size={14} />
          </label>
        ) : (
          <div className="org-switch">
            <span className="org-avatar">
              <Palette size={17} />
            </span>
            <span>Your workspace</span>
          </div>
        )}
        <nav aria-label="Main navigation">
          <a className="nav-item active" href="/" aria-current="page">
            <LayoutGrid size={18} />
            Overview
          </a>
          <a className="nav-item" href="#stores">
            <StoreIcon size={18} />
            Stores<span className="nav-count">{stores.length}</span>
          </a>
          <a className="nav-item" href="#integrations">
            <PlugZap size={18} />
            Integrations
          </a>
          <div className="nav-item muted">
            <ChartNoAxesCombined size={18} />
            Analytics<span className="soon">Soon</span>
          </div>
          <div className="nav-item muted">
            <Sparkles size={18} />
            Ask your business<span className="soon">Soon</span>
          </div>
        </nav>
        <div className="sidebar-bottom">
          <div className="phase-card">
            <span className="phase-dot" />
            THE FOUNDATION<div>Your business starts here.</div>
            <p>
              Bring your stores together.
              <br />
              Build a clearer picture.
            </p>
          </div>
          {me && (
            <button
              className="nav-item"
              onClick={() => {
                setError('');
                setModal('tenant');
              }}
            >
              <Plus size={17} />
              New organization
            </button>
          )}
          <div className="profile">
            <span className="profile-avatar">{me ? me.user.name.slice(0, 1) : 'G'}</span>
            <div>
              <strong>{me?.user.name ?? 'Welcome'}</strong>
              <small>{membership?.role ?? 'Your commerce workspace'}</small>
            </div>
            {me && (
              <button className="icon-button" onClick={logout} aria-label="Sign out">
                <LogOut size={16} />
              </button>
            )}
          </div>
        </div>
      </aside>
      <div className="main-shell">
        <header className="topbar">
          <div>
            Workspace <span>/</span> <strong>Overview</strong>
          </div>
          <div className="topbar-actions">
            <span className="environment">
              <span />
              Local workspace
            </span>
            {me && (
              <div className="mobile-account">
                <button
                  className="icon-button"
                  aria-label="New organization"
                  onClick={() => {
                    setError('');
                    setModal('tenant');
                  }}
                >
                  <Plus size={17} />
                </button>
                <button className="icon-button" aria-label="Sign out" onClick={logout}>
                  <LogOut size={17} />
                </button>
              </div>
            )}
          </div>
        </header>
        <main>
          <div className="page-heading">
            <div className="eyebrow">A LITTLE CLARITY. A BIGGER PICTURE.</div>
            <div className="heading-row">
              <div>
                <h1>Your business, in view.</h1>
                <p>One home for your stores. A foundation for what comes next.</p>
              </div>
              {me && (
                <button
                  className="button primary"
                  disabled={!!tenant && !manage}
                  onClick={() => {
                    setError('');
                    setModal(tenant ? 'store' : 'tenant');
                  }}
                >
                  <Plus size={16} />
                  {tenant ? 'Add a store' : 'Create organization'}
                </button>
              )}
            </div>
          </div>
          {notice && (
            <div className="notice" role="status">
              <Check size={16} />
              {notice}
              <button
                className="icon-button"
                aria-label="Dismiss notification"
                onClick={() => setNotice('')}
              >
                <X size={15} />
              </button>
            </div>
          )}
          {error && !modal && (
            <div className="error" role="alert">
              {error}
            </div>
          )}
          <section className="hero">
            <div className="hero-copy">
              <span className="pill">
                <span />A CONNECTED COMMERCE WORKSPACE
              </span>
              <h2>
                Different stores.
                <br />
                One shared perspective.
              </h2>
              <p>
                Organize your business today. Connect sales, marketing, and inventory as your
                workspace grows.
              </p>
              {!me ? (
                <a
                  className="button dark"
                  href="/api/auth/login"
                  aria-disabled={loading || offline}
                  onClick={(event) => {
                    if (loading || offline) event.preventDefault();
                  }}
                >
                  {loading ? 'Checking your workspace…' : 'Sign in or create an account'}
                  <ArrowRight size={16} />
                </a>
              ) : (
                <a className="text-link" href="#stores">
                  Explore your stores
                  <ArrowRight size={16} />
                </a>
              )}
            </div>
            <div className="hero-art" aria-hidden="true">
              <div className="art-orbit orbit-one" />
              <div className="art-orbit orbit-two" />
              <div className="tile tile-art">
                <Palette size={26} />
                <span>Made with purpose.</span>
                <div className="abstract-art">
                  <i />
                  <b />
                  <em />
                </div>
              </div>
              <div className="tile tile-hub">
                <Layers3 size={30} />
              </div>
              <div className="tile tile-store">
                <StoreIcon size={24} />
                <span>
                  Your stores,
                  <br />
                  <strong>together.</strong>
                </span>
              </div>
              <span className="art-star">✳</span>
            </div>
          </section>
          {offline && (
            <div className="setup-note" role="status">
              <Settings2 size={20} />
              <div>
                <strong>Your local services are not running yet.</strong>
                <p>
                  Start the local services and application using the project’s setup guide, then
                  refresh. No business data is shown here until you sign in.
                </p>
              </div>
            </div>
          )}
          <section className="summary-grid" aria-label="Workspace summary">
            <div className="summary-card">
              <span className="summary-icon">
                <StoreIcon size={19} />
              </span>
              <div>
                <span>Stores in this organization</span>
                <strong>
                  {loading || storeLoading ? '—' : stores.length}
                  <small>All in one place</small>
                </strong>
              </div>
            </div>
            <div className="summary-card">
              <span className="summary-icon">
                <ShieldCheck size={19} />
              </span>
              <div>
                <span>Workspace access</span>
                <strong className="word-value">
                  {me ? 'Protected' : 'Sign-in required'}
                  <small>
                    {me ? 'Organization-scoped access' : 'Your data stays with your business'}
                  </small>
                </strong>
              </div>
            </div>
            <div className="summary-card">
              <span className="summary-icon">
                <PlugZap size={19} />
              </span>
              <div>
                <span>Live data connections</span>
                <strong className="word-value">
                  <a href="#integrations">View integrations</a>
                  <small>Shopify, Google Ads & Meta</small>
                </strong>
              </div>
            </div>
          </section>
          <Integrations
            tenant={tenant}
            signedIn={Boolean(me)}
            stores={stores}
            canManage={Boolean(manage)}
            csrfToken={me?.csrfToken ?? ''}
          />
          <section id="stores" className="stores-section">
            <div className="section-heading">
              <div>
                <h2>
                  Your stores <span className="count">{stores.length}</span>
                </h2>
                <p>A space for every part of your business.</p>
              </div>
              <label className="search">
                <Search size={16} />
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Find a store"
                  aria-label="Find a store"
                />
              </label>
            </div>
            {loading || storeLoading ? (
              <div className="empty-state">
                <LoaderCircle className="spin" />
                Loading your workspace…
              </div>
            ) : stores.length > 0 ? (
              <div className="store-grid">
                {stores
                  .filter((s) => s.name.toLowerCase().includes(query.toLowerCase()))
                  .map((store, index) => (
                    <article className="store-card" key={store.id}>
                      <div
                        className="store-cover"
                        style={{
                          background: illustrationColors[index % illustrationColors.length],
                        }}
                      >
                        <div className={`store-art art-${index % 3}`}>
                          <i />
                          <b />
                          <em />
                        </div>
                        <span className="store-type">
                          {verticals.find((v) => v[0] === store.vertical)?.[1]}
                        </span>
                      </div>
                      <div className="store-content">
                        <h3>{store.name}</h3>
                        <div className="store-meta">
                          <Globe2 size={13} />
                          {store.currency}
                          <span>·</span>
                          {store.timezone.replaceAll('_', ' ')}
                        </div>
                        <div className="store-footer">
                          <span>
                            <i />
                            Awaiting first connection
                          </span>
                          <span className="mini-arrow">
                            <ArrowUpRight size={15} />
                          </span>
                        </div>
                      </div>
                    </article>
                  ))}
                {stores.filter((s) => s.name.toLowerCase().includes(query.toLowerCase())).length ===
                  0 && <div className="empty-state">No stores match “{query}”.</div>}
              </div>
            ) : (
              <div className="empty-state">
                <span className="empty-icon">
                  <StoreIcon size={27} />
                </span>
                <h3>
                  {me ? 'Make room for your first store.' : 'Your stores will feel at home here.'}
                </h3>
                <p>
                  {me
                    ? 'Add a store, choose its category, and set its reporting preferences.'
                    : 'Sign in to create your organization and add your stores.'}
                </p>
                {me && (
                  <button
                    className="button secondary"
                    disabled={!!tenant && !manage}
                    onClick={() => {
                      setError('');
                      setModal(tenant ? 'store' : 'tenant');
                    }}
                  >
                    <Plus size={16} />
                    {tenant ? 'Add your first store' : 'Create your organization'}
                  </button>
                )}
              </div>
            )}
          </section>
          <section className="next-section">
            <div className="next-icon">
              <Sparkles size={22} />
            </div>
            <div>
              <span className="eyebrow">UP NEXT</span>
              <h3>From scattered data to confident decisions.</h3>
              <p>
                Connections, business dashboards, and grounded AI answers will arrive in the next
                build phases.
              </p>
            </div>
            <span className="phase-badge">Phase 2 of 10</span>
          </section>
          <footer>
            COMMERCE HUB <span>A clearer view of your business.</span>
          </footer>
        </main>
      </div>
      {modal && (
        <div
          className="modal-backdrop"
          onKeyDown={(e) => {
            if (e.key === 'Escape' && !busy) setModal(null);
          }}
        >
          <section
            ref={dialogRef}
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="modal-title"
          >
            <button
              className="modal-close icon-button"
              aria-label="Close dialog"
              disabled={busy}
              onClick={() => setModal(null)}
            >
              <X size={21} />
            </button>
            <span className="empty-icon">
              <StoreIcon size={24} />
            </span>
            <h2 id="modal-title">
              {modal === 'tenant' ? 'Create your organization' : 'Add a store'}
            </h2>
            <p>
              {modal === 'tenant'
                ? 'An organization keeps your business and its stores together.'
                : 'Set up the basics. You can connect your data in the next phase.'}
            </p>
            <form onSubmit={submit}>
              <label>
                {modal === 'tenant' ? 'Organization name' : 'Store name'}
                <input
                  required
                  minLength={2}
                  maxLength={100}
                  name="name"
                  placeholder={modal === 'tenant' ? 'Your business name' : 'e.g. Atelier Studio'}
                />
              </label>
              {modal === 'store' && (
                <>
                  <label>
                    Business category
                    <select name="vertical" defaultValue="home-art">
                      {verticals.map(([id, label]) => (
                        <option key={id} value={id}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <div className="form-row">
                    <label>
                      Reporting currency
                      <select name="currency" defaultValue="USD">
                        {['USD', 'CAD', 'GBP', 'EUR', 'AUD', 'INR', 'JPY'].map((c) => (
                          <option key={c}>{c}</option>
                        ))}
                      </select>
                    </label>
                    <label>
                      Timezone
                      <input
                        required
                        name="timezone"
                        defaultValue="America/Los_Angeles"
                        list="timezones"
                      />
                      <datalist id="timezones">
                        {[
                          'America/Los_Angeles',
                          'America/New_York',
                          'Europe/London',
                          'Europe/Paris',
                          'Asia/Kolkata',
                          'Australia/Sydney',
                          'UTC',
                        ].map((t) => (
                          <option key={t} value={t} />
                        ))}
                      </datalist>
                    </label>
                  </div>
                </>
              )}
              {error && (
                <div className="error" role="alert">
                  {error}
                </div>
              )}
              <button className="button primary" disabled={busy}>
                {busy ? <LoaderCircle className="spin" size={16} /> : <Plus size={16} />}{' '}
                {busy ? 'Saving…' : modal === 'tenant' ? 'Create organization' : 'Add store'}
              </button>
            </form>
          </section>
        </div>
      )}
    </div>
  );
}
