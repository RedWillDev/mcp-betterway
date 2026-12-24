const $ = (id) => document.getElementById(id);
const titles = {
  overview: "Vue d’ensemble",
  catalog: "Catalogue",
  policies: "Profils et politiques",
  activity: "Activité et incidents",
  approvals: "Approbations",
};
let token = "",
  tab = "overview",
  overview = null,
  after = "",
  previous = [],
  next = null,
  query = "",
  session = 0,
  catalogRequest = 0,
  policyProfile = "",
  policyAfter = "",
  policyPrevious = [],
  policyNext = null,
  policyRequest = 0;
let historyPage = 0;
const node = (tag, text, className) => {
  const e = document.createElement(tag);
  if (text !== undefined) e.textContent = String(text);
  if (className) e.className = className;
  return e;
};
const fmt = new Intl.NumberFormat("fr-FR");
const number = (value) =>
  value === null || value === undefined ? "—" : fmt.format(value);
const date = (value) => (value ? new Date(value).toLocaleString("fr-FR") : "—");
const ms = (value) =>
  value === null ? "—" : `${number(Math.round(value))} ms`;
const money = (value) =>
  new Intl.NumberFormat("fr-FR", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 6,
  }).format(value / 1_000_000);
const badge = (text, kind = "") => node("span", text, `badge ${kind}`);
const status = (text) =>
  badge(
    text,
    {
      ready: "good",
      offline: "bad",
      ok: "good",
      valid: "good",
      expired: "bad",
      expiring: "warn",
      pending: "warn",
      approved: "good",
      read: "blue",
      write: "warn",
      destructive: "bad",
    }[text] ?? "",
  );
const groups = (values) => {
  const box = node("div", undefined, "tag-list");
  for (const value of values) box.append(badge(value, "blue"));
  if (!values.length) box.append(node("span", "—", "muted"));
  return box;
};
function table(headers, rows) {
  const wrap = node("div", undefined, "table-wrap");
  if (!rows.length) {
    wrap.append(node("p", "Aucune donnée disponible", "empty"));
    return wrap;
  }
  const t = node("table"),
    head = node("thead"),
    hr = node("tr");
  for (const h of headers) hr.append(node("th", h));
  head.append(hr);
  t.append(head);
  const body = node("tbody");
  for (const row of rows) {
    const tr = node("tr");
    for (const value of row) {
      const cell = node("td");
      if (value instanceof Node) cell.append(value);
      else cell.textContent = String(value ?? "—");
      tr.append(cell);
    }
    body.append(tr);
  }
  t.append(body);
  wrap.append(t);
  return wrap;
}
function panel(title, content, subtitle) {
  const p = node("div", undefined, "panel"),
    top = node("div", undefined, "panel-top"),
    heading = node("div");
  heading.append(node("h2", title));
  if (subtitle) heading.append(node("p", subtitle, "muted"));
  top.append(heading);
  p.append(top, content);
  return p;
}
function metric(label, value, detail) {
  const c = node("div", undefined, "metric");
  c.append(
    node("div", label, "label"),
    node("div", value, "number"),
    node("div", detail, "detail"),
  );
  return c;
}
function notice(text, error = false) {
  const e = $("notice");
  e.textContent = text;
  e.hidden = !text;
  e.className = `notice ${error ? "error" : ""}`;
}
function authReset(message = "") {
  session++;
  historyPage = 0;
  token = "";
  overview = null;
  query = "";
  after = "";
  previous = [];
  next = null;
  policyProfile = "";
  policyAfter = "";
  policyPrevious = [];
  policyNext = null;
  $("app").hidden = true;
  $("auth").hidden = false;
  $("login-error").textContent = message;
  $("token").value = "";
  $("query").value = "";
  $("catalog-count").textContent = "";
  notice("");
  for (const id of [
    "overview",
    "policies",
    "activity",
    "approvals",
    "catalog-table",
  ])
    $(id).replaceChildren();
}
async function api(path, method = "GET") {
  const active = session,
    secret = token;
  const response = await fetch(path, {
    method,
    headers: { Authorization: `Bearer ${secret}` },
    cache: "no-store",
    credentials: "omit",
  });
  if (active !== session) throw new Error("Session terminée");
  if (response.status === 401 || response.status === 403) {
    authReset("Jeton opérateur invalide, expiré ou non autorisé.");
    throw new Error("Accès refusé");
  }
  if (!response.ok) throw new Error(`Erreur HTTP ${response.status}`);
  const data = await response.json();
  if (active !== session) throw new Error("Session terminée");
  return data;
}
function renderOverview(d) {
  const root = $("overview"),
    m = d.metrics,
    servers = d.servers,
    ready = servers.filter((s) => s.state === "ready").length;
  const cards = node("div", undefined, "metrics");
  cards.append(
    metric(
      "Serveurs disponibles",
      `${ready} / ${servers.length}`,
      `${number(servers.reduce((n, s) => n + s.tools, 0))} outils détectés`,
    ),
    metric(
      "Événements observés",
      number(m.events),
      `${number(m.dispatched)} ${m.dispatched === 1 ? "appel démarré" : "appels démarrés"}`,
    ),
    metric("Latence p95", ms(m.p95Ms), `p50 ${ms(m.p50Ms)}`),
    metric(
      "Coût estimé",
      m.knownCostCalls ? money(m.estimatedCostMicrosUsd) : "—",
      `${number(m.knownCostCalls)} tarifés · ${number(m.unknownCostCalls)} sans estimation`,
    ),
  );
  const grid = node("div", undefined, "columns");
  grid.append(
    panel(
      "Santé des serveurs",
      table(
        ["Serveur", "État", "Transport", "Outils", "Dernier refresh"],
        servers.map((s) => [
          s.server,
          status(s.state),
          s.transport,
          number(s.tools),
          date(s.lastRefresh),
        ]),
      ),
    ),
    panel("Issues des opérations", outcomes(m), "Échantillon conservé"),
  );
  const second = node("div", undefined, "columns");
  second.append(
    panel(
      "Outils les plus sollicités",
      table(
        ["Outil", "Événements", "p95", "Coût estimé"],
        m.byTool
          .slice(0, 8)
          .map((t) => [
            t.toolId,
            number(t.events),
            ms(t.p95Ms),
            t.knownCostCalls ? money(t.estimatedCostMicrosUsd) : "—",
          ]),
      ),
    ),
    panel(
      "Recommandations de visibilité",
      table(
        ["Outil", "Appels réussis", "p95", "Action suggérée"],
        d.recommendations.map((t) => [
          t.toolId,
          number(t.successfulCalls),
          ms(t.p95Ms),
          badge("Visibilité directe", "blue"),
        ]),
      ),
      "Lecture seulement · au moins 3 succès observés",
    ),
  );
  root.replaceChildren(
    cards,
    grid,
    second,
    panel(
      "Fournisseurs universels",
      table(
        ["Fournisseur", "Outil", "Estimation / appel"],
        d.providers.map((p) => [
          p.id,
          p.toolId,
          p.estimatedCostMicrosUsd === null
            ? "Inconnue"
            : money(p.estimatedCostMicrosUsd),
        ]),
      ),
    ),
  );
}
function outcomes(m) {
  const box = node("div");
  if (!m.events) box.append(node("p", "Aucune activité observée", "empty"));
  for (const [label, count] of Object.entries(m.outcomes)) {
    const row = node("div", undefined, "bar-row"),
      bar = node("progress");
    bar.max = m.events;
    bar.value = count;
    bar.setAttribute("aria-label", label);
    row.append(node("span", label), bar, node("span", number(count)));
    box.append(row);
  }
  return box;
}
function credential(c) {
  const box = node("div");
  box.append(status(c.status));
  if (c.expiresAt) box.append(node("div", date(c.expiresAt), "muted"));
  return box;
}
function renderPolicies(d) {
  const root = $("policies");
  const detail = node("div"),
    select = node("select");
  select.id = "policy-profile";
  select.setAttribute("aria-label", "Profil à examiner");
  for (const p of d.profiles) {
    const option = node("option", p.name);
    option.value = p.name;
    select.append(option);
  }
  if (!d.profiles.some((p) => p.name === policyProfile))
    policyProfile = d.profiles[0]?.name ?? "";
  select.value = policyProfile;
  const results = node("div");
  results.id = "policy-table";
  const pager = node("div", undefined, "pager"),
    back = node("button", "← Précédent", "outline"),
    forward = node("button", "Suivant →", "outline");
  back.id = "policy-previous";
  forward.id = "policy-next";
  back.disabled = true;
  forward.disabled = true;
  pager.append(back, forward);
  detail.append(select, results, pager);
  select.addEventListener("change", () => {
    policyProfile = select.value;
    policyAfter = "";
    policyPrevious = [];
    void renderPolicyPage().catch((e) => {
      if (token) notice(e.message, true);
    });
  });
  back.addEventListener("click", () => {
    if (!policyPrevious.length) return;
    policyAfter = policyPrevious.pop();
    void renderPolicyPage().catch((e) => {
      if (token) notice(e.message, true);
    });
  });
  forward.addEventListener("click", () => {
    if (!policyNext) return;
    policyPrevious.push(policyAfter);
    policyAfter = policyNext;
    void renderPolicyPage().catch((e) => {
      if (token) notice(e.message, true);
    });
  });
  root.replaceChildren(
    panel(
      "Profils et droits",
      table(
        [
          "Profil",
          "Groupes",
          "Grants / directs",
          "Deny",
          "Quota/min",
          "Concurrence",
          "Code Mode",
          "Jeton",
        ],
        d.profiles.map((p) => [
          p.name,
          groups(p.groups),
          `${p.grantedCount} / ${p.directCount}`,
          p.deniedCount,
          p.maxCalls,
          p.maxConcurrent,
          badge(p.codeMode ? "Actif" : "Inactif", p.codeMode ? "good" : ""),
          credential(p.credential),
        ]),
      ),
      `${number(d.configuredRules)} règles configurées · modification via fichier de configuration`,
    ),
    panel(
      "Règles détaillées par profil",
      detail,
      "Droits accordés ou refusés même si le serveur est indisponible",
    ),
    panel(
      "Groupes",
      table(
        ["Groupe", "Règles d’outils", "Profils"],
        d.groups.map((g) => [g.name, g.tools, g.profiles]),
      ),
      `${number(d.groupCount)} groupes · 100 premiers par volume`,
    ),
    panel(
      "Expiration des identifiants",
      table(
        ["Identité / serveur", "État"],
        [
          ["Opérateur", credential(d.adminCredential)],
          ...d.servers.map((s) => [s.server, credential(s.credential)]),
        ],
      ),
    ),
  );
}
async function renderPolicyPage() {
  if (!policyProfile) return;
  const request = ++policyRequest,
    snapshot = session;
  $("policy-previous").disabled = true;
  $("policy-next").disabled = true;
  const data = await api(
    `/admin/policy?${new URLSearchParams({ profile: policyProfile, after: policyAfter, limit: "30" })}`,
  );
  if (snapshot !== session || tab !== "policies" || request !== policyRequest)
    return;
  policyNext = data.next;
  $("policy-table").replaceChildren(
    table(
      ["Outil configuré", "Groupes", "Effet", "Visibilité", "Décision"],
      data.items.map((r) => [
        r.id,
        groups(r.groups),
        r.effect ? status(r.effect) : "—",
        r.direct ? "Directe" : "Découverte",
        badge(
          r.decision === "allowed"
            ? "Accordé"
            : r.decision === "denied"
              ? "Refus explicite"
              : "Hors groupes",
          r.decision === "allowed" ? "good" : "warn",
        ),
      ]),
    ),
  );
  $("policy-previous").disabled = !policyPrevious.length;
  $("policy-next").disabled = !policyNext;
}
function historyPanel(d) {
  const title=historyPage?"Historique conservé":"Historique récent";
  const body=node("div");
  const render=events=>body.replaceChildren(table(
    ["Horodatage", "Profil", "Outil", "Issue", "Latence", "Coût estimé"],
    events.map(e=>[date(e.timestamp),e.profile,e.toolId,status(e.outcome),ms(e.durationMs),
      e.estimatedCostMicrosUsd==null?"—":money(e.estimatedCostMicrosUsd)]),
  ));
  const mode=d.history==="sqlite"?"SQLite":d.history==="degraded"?"Écriture SQLite en erreur":"Mémoire";
  const result=panel(title,body,`${mode} · ${number(d.metrics.events)} sur ${number(d.retention.maxEvents)} événements · ${number(d.retention.retentionMs / 1000)} s de rétention`);
  const controls=node("div",undefined,"tag-list");
  const change=async page=>{
    const active=session;
    try {
      const entries=page?(await api("/admin/audit")).reverse():d.recent;
      if(active!==session||!result.isConnected)return;
      historyPage=Math.min(page,Math.max(0,Math.ceil(entries.length/50)-1));
      render(entries.slice(historyPage*50,historyPage*50+50));
      result.querySelector("h2").textContent=historyPage?"Historique conservé":"Historique récent";
      previous.disabled=historyPage===0;
      next.disabled=(historyPage+1)*50>=entries.length;
    }catch(error){if(active===session&&token)notice(error.message,true);}
  };
  const previous=node("button","Plus récents"),next=node("button","Plus anciens");
  previous.disabled=!historyPage;
  next.disabled=d.metrics.events<=50;
  previous.onclick=()=>void change(historyPage-1);
  next.onclick=()=>void change(historyPage+1);
  controls.append(previous,next);
  if(d.metrics.events>50)result.querySelector(".panel-top").append(controls);
  render(d.recent);
  if(historyPage)void change(historyPage);
  return result;
}
function renderActivity(d) {
  const m = d.metrics,
    root = $("activity");
  root.replaceChildren(
    panel(
      "Incidents upstream",
      table(
        ["Serveur", "Motif", "État", "Ouverture", "Résolution", "Occurrences"],
        d.incidents.map((i) => [
          i.server,
          i.reason,
          i.resolvedAt ? badge("Résolu", "good") : badge("Actif", "bad"),
          date(i.openedAt),
          date(i.resolvedAt),
          i.failures,
        ]),
      ),
    ),
    panel(
      "Trafic HTTP",
      table(
        ["Surface", "Requêtes", "Erreurs 4xx", "Erreurs 5xx", "p95"],
        d.httpMetrics.map((h) => [
          h.surface,
          h.requests,
          h.clientErrors,
          h.serverErrors,
          ms(h.p95Ms),
        ]),
      ),
      "Requêtes transportées, y compris les refus HTTP",
    ),
    historyPanel(d),
    panel(
      "Activité par profil",
      table(
        ["Profil", "Événements", "Succès", "p95", "Coût"],
        m.byProfile.map((p) => [
          p.profile,
          p.events,
          p.successful,
          ms(p.p95Ms),
          p.knownCostCalls ? money(p.estimatedCostMicrosUsd) : "—",
        ]),
      ),
    ),
  );
}
async function renderCatalog() {
  const snapshot = session,
    request = ++catalogRequest;
  $("previous").disabled = true;
  $("next").disabled = true;
  const p = await api(
    `/admin/catalog?${new URLSearchParams({ query, after, limit: "30" })}`,
  );
  if (snapshot !== session || tab !== "catalog" || request !== catalogRequest)
    return;
  next = p.next;
  $("catalog-count").textContent = `${number(p.total)} outils correspondants`;
  $("catalog-table").replaceChildren(
    table(
      [
        "Outil",
        "Description",
        "Groupes",
        "Effet",
        "Visibilité",
        "Profils autorisés",
      ],
      p.items.map((t) => [
        t.id,
        t.description,
        groups(t.groups),
        t.effect ? status(t.effect) : badge("Non accordé", "warn"),
        badge(t.direct ? "Directe" : "Découverte"),
        groups(t.profiles),
      ]),
    ),
  );
  $("previous").disabled = !previous.length;
  $("next").disabled = !next;
}
async function renderApprovals() {
  const data = await api("/admin/approvals");
  if (tab !== "approvals" || !token) return;
  const rows = data.map((a) => {
    const details = node("details"),
      summary = node("summary", "Examiner les arguments"),
      pre = node(
        "pre",
        JSON.stringify(a.arguments, null, 2),
        "approval-details",
      ),
      actions = node("div", undefined, "approval-actions");
    details.append(summary, pre);
    if (a.status === "pending") {
      for (const [action, label, kind] of [
        ["approve", "Approuver", "primary"],
        ["deny", "Refuser", "danger"],
      ]) {
        const button = node("button", label, kind);
        button.addEventListener("click", async () => {
          button.disabled = true;
          try {
            await api(
              `/admin/approvals/${encodeURIComponent(a.id)}/${action}`,
              "POST",
            );
            notice(
              action === "approve"
                ? "Approbation enregistrée"
                : "Demande refusée",
            );
            await renderApprovals();
          } catch (e) {
            if (token) notice(e.message, true);
          } finally {
            button.disabled = false;
          }
        });
        actions.append(button);
      }
      details.append(actions);
    }
    return [
      a.profile,
      a.toolId,
      status(a.effect),
      status(a.status),
      date(a.expiresAt),
      details,
    ];
  });
  $("approvals").replaceChildren(
    panel(
      "Demandes d’approbation",
      table(
        ["Profil", "Outil", "Effet", "État", "Expiration", "Décision"],
        rows,
      ),
      "Examiner les arguments exacts avant la décision",
    ),
  );
}
async function refresh(automatic = false) {
  if (!token) return;
  const snapshot = session;
  try {
    const data = await api("/admin/overview");
    if (snapshot !== session) return;
    overview = data;
    renderOverview(data);
    renderPolicies(data);
    renderActivity(data);
    $("updated").textContent =
      `Actualisé ${new Date().toLocaleTimeString("fr-FR")}`;
    if (tab === "catalog") await renderCatalog();
    if (tab === "policies") await renderPolicyPage();
    if (
      tab === "approvals" &&
      (!automatic || !$("approvals").querySelector("details[open]"))
    )
      await renderApprovals();
    notice("");
  } catch (e) {
    if (token && snapshot === session) notice(e.message, true);
  }
}
function switchTab(name) {
  tab = name;
  for (const id of Object.keys(titles)) $(id).hidden = id !== name;
  $("page-title").textContent = titles[name];
  for (const button of $("nav").querySelectorAll("button")) {
    if (button.dataset.tab === name)
      button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
  notice("");
  if (name === "catalog")
    void renderCatalog().catch((e) => {
      if (token) notice(e.message, true);
    });
  if (name === "policies")
    void renderPolicyPage().catch((e) => {
      if (token) notice(e.message, true);
    });
  if (name === "approvals")
    void renderApprovals().catch((e) => {
      if (token) notice(e.message, true);
    });
}
$("login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector("button");
  button.disabled = true;
  token = $("token").value.trim();
  $("token").value = "";
  session++;
  try {
    overview = await api("/admin/overview");
    $("auth").hidden = true;
    $("app").hidden = false;
    switchTab("overview");
    renderOverview(overview);
    renderPolicies(overview);
    renderActivity(overview);
    $("updated").textContent =
      `Actualisé ${new Date().toLocaleTimeString("fr-FR")}`;
  } catch (e) {
    if (token) authReset(e.message);
  } finally {
    button.disabled = false;
  }
});
$("nav").addEventListener("click", (e) => {
  const button = e.target.closest("button[data-tab]");
  if (button) switchTab(button.dataset.tab);
});
$("logout").addEventListener("click", () => authReset());
$("refresh").addEventListener("click", () => void refresh());
$("catalog-form").addEventListener("submit", (e) => {
  e.preventDefault();
  query = $("query").value;
  after = "";
  previous = [];
  void renderCatalog().catch((e) => {
    if (token) notice(e.message, true);
  });
});
$("next").addEventListener("click", () => {
  if (!next) return;
  previous.push(after);
  after = next;
  void renderCatalog().catch((e) => {
    if (token) notice(e.message, true);
  });
});
$("previous").addEventListener("click", () => {
  if (!previous.length) return;
  after = previous.pop();
  void renderCatalog().catch((e) => {
    if (token) notice(e.message, true);
  });
});
setInterval(() => {
  if (token && !document.hidden) void refresh(true);
}, 15_000);
