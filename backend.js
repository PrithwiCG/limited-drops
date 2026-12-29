/* Connects the store to Supabase: accounts, data and pictures. Security rules live in 2-supabase/schema.sql. */
(() => {
  const C = window.PD_CONFIG || {};
  if (!C.supabaseUrl || /YOUR-/.test(C.supabaseUrl + C.supabaseKey)) return; // no keys yet: the store opens in preview mode
  // someone arriving from the link in a sign-in email. Read before Supabase clears it from the address
  const back = new URLSearchParams(location.hash.slice(1));
  const link = back.has('access_token') ? back.get('type') || 'link' : back.has('error_code') || back.has('error_description') ? 'error' : '';
  const sb = supabase.createClient(C.supabaseUrl, C.supabaseKey);
  window.PD_LIVE = true;
  const must = ({ data, error }) => { if (error) throw error; return data; };
  let me = null; const subs = new Set();

  const read = async p => {
    if (p.startsWith('codes/') && !me?.canEdit) return must(await sb.rpc('verify_code', { c: p.slice(6) }));
    return must(await sb.from('docs').select('data').eq('path', p).maybeSingle())?.data ?? null;
  };
  const list = async c => {
    const q = sb.from('docs').select('path,data').eq('coll', c).order('path').limit(1000);
    if (c !== 'wallpapers') return must(await q);
    const [rows, h] = await Promise.all([q, sb.rpc('held')]), held = h.data || {}; // single copies whose payment is being checked
    return must(rows).map(r => { const n = held[r.path.slice(11)]; return n ? { ...r, data: { ...r.data, held: n } } : r; });
  };
  // live updates: check every 30 seconds, and at once after a save
  const watch = (load, cb, fail) => {
    let last, on = true, bad = false;
    const run = async () => { if (!on) return; try { const v = await load(), t = JSON.stringify(v); bad = false; if (t !== last) { last = t; cb(v); } } catch (e) { if (!bad && fail) fail(e); bad = true; } };
    subs.add(run); run(); const h = setInterval(() => document.hidden || run(), 30000);
    return () => { on = false; subs.delete(run); clearInterval(h); };
  };
  window.PD_FRESH = () => Promise.all([...subs].map(f => f()));
  const snap = v => ({ exists: v !== null, data: () => v });
  const db = {
    doc: p => ({
      get: async () => snap(await read(p)),
      set: async v => { must(await sb.from('docs').upsert({ path: p, data: v, updated_at: new Date().toISOString() })); await Promise.all([...subs].map(f => f())); },
      onSnapshot: (cb, fail) => watch(() => read(p), v => cb(snap(v)), fail)
    }),
    collection: c => ({
      onSnapshot: (cb, fail) => watch(() => list(c), rows => cb({ docs: rows.map(r => ({ id: r.path.slice(c.length + 1), data: () => r.data })) }), fail)
    })
  };
  const user = {
    async me() {
      const { data: { session } } = await sb.auth.getSession();
      if (!session) return me = null;
      const { data: got, error } = await sb.auth.getUser();
      if (error) { if (error.status === 401 || error.status === 403) { await sb.auth.signOut({ scope: 'local' }); return me = null; } throw error; }
      const u = got.user, p = must(await sb.from('profiles').select('name,phone,is_admin').eq('id', u.id).maybeSingle()) || {};
      const viaGoogle = (u.app_metadata?.providers || []).includes('google');
      return me = { id: u.id, email: u.email, name: p.name || u.user_metadata?.full_name || '', phone: p.phone || '', avatarUrl: '', canEdit: !!p.is_admin, hasPassword: !!u.user_metadata?.pw_set || viaGoogle };
    },
    profiles: async () => ({})
  };
  const assets = {
    async upload(blob, kind) {
      const b = kind === 'master' ? 'masters' : 'previews', n = crypto.randomUUID() + '.jpg';
      must(await sb.storage.from(b).upload(n, blob, { contentType: 'image/jpeg', cacheControl: '31536000' }));
      return { id: `sb:${b}/${n}` };
    }
  };
  // previews are public; full-size files get a 5-minute link, only for their buyer or the admin
  window.PD_URL = id => {
    const [, b, n] = id.match(/^sb:(\w+)\/(.+)$/) || [];
    if (b === 'previews') return sb.storage.from(b).getPublicUrl(n).data.publicUrl;
    return sb.storage.from('masters').createSignedUrl(n, 300).then(must).then(d => d.signedUrl);
  };
  window.PD_AUTH = {
    google: !!C.google, link,
    code: async (email, isNew) => must(await sb.auth.signInWithOtp({ email, options: { shouldCreateUser: isNew, emailRedirectTo: location.origin + '/' } })),
    verify: async (email, token, type) => must(await sb.auth.verifyOtp({ email, token, type })),
    password: async (email, password) => must(await sb.auth.signInWithPassword({ email, password })),
    reset: async email => must(await sb.auth.resetPasswordForEmail(email, { redirectTo: location.origin + '/' })),
    setPassword: async password => must(await sb.auth.updateUser({ password, data: { pw_set: true } })),
    saveProfile: async ({ name, phone }) => {
      const { data: { session } } = await sb.auth.getSession();
      must(await sb.from('profiles').update({ name, phone }).eq('id', session.user.id));
    },
    googleSignIn: async () => must(await sb.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: location.origin + location.pathname } })),
    out: () => sb.auth.signOut()
  };
  // the Bid page: every rule is checked by the database (2-supabase/auction.sql)
  const auc = async (fn, args) => must(await sb.rpc('auction_' + fn, args));
  window.PD_AUC = {
    list: () => auc('list'), check: code => auc('check', { p_code: code }), create: a => auc('create', a),
    bid: (id, amount) => auc('bid', { p_id: id, p_amount: amount }), ref: (id, what, ref) => auc('ref', { p_id: id, p_what: what, p_ref: ref }),
    review: (id, ok) => auc('review', { p_id: id, p_ok: ok }), received: id => auc('received', { p_id: id }), cancel: id => auc('cancel', { p_id: id }), release: id => auc('release', { p_id: id }), transfer: id => auc('transfer', { p_id: id })
  };
  // the two server functions: pay (Razorpay) and send-pack (email)
  const call = async (name, body) => {
    const { data, error } = await sb.functions.invoke(name, { body });
    if (!error) return data;
    const r = error.context, d = r && typeof r.json === 'function' ? await r.json().catch(() => null) : null;
    if (r?.status === 404) throw { code: 'no_route', message: 'The ' + name + ' function was not found.' };
    throw d?.code ? d : error; // no answer at all: the page decides what to say
  };
  if (C.email) window.PD_MAIL = {
    // with "to": sent by the admin. Without it: to the signed-in buyer's own Gmail, for their own order
    send: async m => {
      const f = new FormData();
      for (const k of ['to', 'subject', 'body', 'order', 'code']) if (m[k]) f.append(k, m[k]);
      f.append('from', document.title); f.append('site', location.origin + location.pathname);
      for (const x of m.files) f.append('file', new File([x.blob], x.name, { type: x.blob.type }));
      return call('send-pack', f);
    }
  };
  if (C.pay) window.PD_PAY = {
    create: b => call('pay', { action: 'create', ...b }),
    confirm: b => call('pay', { action: 'confirm', ...b }),
    // opens Razorpay's payment window; gives null if the buyer closes it
    open: async (o, x) => {
      if (!window.Razorpay) await new Promise((ok, no) => { const s = document.createElement('script'); s.src = 'https://checkout.razorpay.com/v1/checkout.js'; s.onload = ok; s.onerror = () => no({ message: 'The payment window did not load. Check your internet and try again.' }); document.head.append(s); });
      return new Promise(ok => new window.Razorpay({
        key: o.key, order_id: o.order, amount: o.amount, currency: 'INR', name: x.store, description: x.text,
        prefill: { name: x.name, email: x.email }, theme: { color: '#063f66' },
        handler: ok, modal: { ondismiss: () => ok(null), confirm_close: true }
      }).open());
    }
  };
  const parts = { db, user, assets };
  window.claude = { use: async n => parts[n] || null };
})();
