#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

/**
 * CodeTraxis — Phase H.1: Isolated Reproduction & Independent Ablation Harness
 *
 * Builds two isolated source fixtures in os.tmpdir():
 *   1. appointment-fixture: clean-room reproduction of the Phase I.1 defects
 *      (FTS local prop flooding, broken service->Axios instance edge, broken
 *      RTK thunk.fulfilled->reducer edge, direct-callable Axios retry inside
 *      nested interceptor callback, plus adversarial shadowed/ambiguous/external bindings).
 *   2. billing-fixture: independent domain (invoicing & billing ledger) verifying
 *      generalization across workflow tracing, exact locate, and local-symbol lookup.
 *
 * Measures against any server/dist (e.g., Phase F frozen dist vs candidate build):
 *   - Candidate recall & distinct-file diversity
 *   - Verified functional relationships & multi-hop paths
 *   - Required obligation satisfaction
 *   - First-page & cumulative evidence delivery (with continuation)
 *   - Source bytes, estimated response tokens, native calls, latency & CPU
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");

const serverDist = path.resolve(
  process.argv[2] || process.env.CODETRAXIS_SERVER_DIST || "/tmp/codetraxis-F02.QVVSoQ/server/dist"
);
const label = process.argv[3] || path.basename(path.dirname(serverDist));

const core = require(path.join(serverDist, "native/codetraxisCore"));
const { ProjectLifecycleController } = require(path.join(serverDist, "utils/indexer/projectLifecycle"));
const { ProjectQueryService } = require(path.join(serverDist, "skills/projectQueryService"));

function writeTree(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function buildAppointmentFixture(root) {
  writeTree(root, {
    "package.json": JSON.stringify({
      name: "appointment-fixture",
      version: "1.0.0",
      dependencies: { axios: "^1.7.0", "@reduxjs/toolkit": "^2.2.0", react: "^19.0.0" },
    }, null, 2),
    "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2020", module: "ESNext", jsx: "react-jsx" } }, null, 2),
    "src/axios/tokenStore.ts": `
let accessToken: string | null = null;
export const getAccessToken = (): string | null => accessToken;
export const setAccessToken = (token: string | null): void => { accessToken = token; };
`,
    "src/axios/services/refreshTokenService.ts": `
import axios from "axios";
import { setAccessToken } from "../tokenStore";

export const postRefreshToken = async (): Promise<void> => {
  const res = await axios.post("/api/auth/refresh/");
  setAccessToken(res.data?.access ?? null);
};
`,
    "src/axios/axios.ts": `
import axios, { AxiosResponse } from "axios";
import { postRefreshToken } from "./services/refreshTokenService";
import { getAccessToken } from "./tokenStore";

const SKIP_REFRESH_URLS = ["/api/auth/login/", "/api/auth/refresh/"];
type QueueCallback = (token: string | null, error: unknown) => void;
let isRefreshing = false;
let failedQueue: QueueCallback[] = [];

const processQueue = (error: unknown, token: string | null): void => {
  failedQueue.forEach((cb) => cb(token, error));
  failedQueue = [];
};

export const smartAxios = axios.create();

smartAxios.interceptors.request.use(async (request) => {
  const token = getAccessToken();
  if (token) {
    request.headers.Authorization = \`Bearer \${token}\`;
  }
  return request;
});

smartAxios.interceptors.response.use(
  (response) => response,
  async (error) => {
    const originalRequest = error.config;
    if (!error.response || error.response.status !== 401) {
      return Promise.reject(error);
    }
    const requestUrl: string = originalRequest.url ?? "";
    if (SKIP_REFRESH_URLS.some((u) => requestUrl.includes(u)) || originalRequest._retry) {
      return Promise.reject(error);
    }
    if (isRefreshing) {
      return new Promise<AxiosResponse>((resolve, reject) => {
        failedQueue.push((token, queueError) => {
          if (queueError || !token) {
            reject(queueError);
          } else {
            originalRequest.headers.Authorization = \`Bearer \${token}\`;
            resolve(smartAxios(originalRequest));
          }
        });
      });
    }
    originalRequest._retry = true;
    isRefreshing = true;
    try {
      await postRefreshToken();
      const newToken = getAccessToken();
      if (!newToken) throw new Error("No access token after refresh");
      processQueue(null, newToken);
      originalRequest.headers.Authorization = \`Bearer \${newToken}\`;
      return smartAxios(originalRequest);
    } catch (refreshError) {
      processQueue(refreshError, null);
      return Promise.reject(refreshError);
    } finally {
      isRefreshing = false;
    }
  }
);
`,
    "src/axios/endpints/profileEndpoints.ts": `
export const profileEndpoints = {
  getClientView: "api/client/client-view/",
  getAppointmentHistoryByClient: "api/client/client-view/",
};
`,
    "src/axios/services/profileService.ts": `
import { smartAxios } from "../axios";
import { profileEndpoints } from "../endpints/profileEndpoints";

export const getAppointmentHistoryByClient = (id: number) => {
  return smartAxios.get(\`\${profileEndpoints.getAppointmentHistoryByClient}\${id}/history/\`);
};

export const computeCancellationFee = (bookingWindowHours: number) => {
  return bookingWindowHours < 24 ? 25 : 0;
};
`,
    "src/redux/slices/profileSlice/asyncthunk.ts": `
import { createAsyncThunk } from "@reduxjs/toolkit";
import { getAppointmentHistoryByClient } from "../../../axios/services/profileService";

export const getAppointmentHistoryByClientThunk = createAsyncThunk(
  "profile/getAppointmentHistoryByClient",
  async (id: number, { rejectWithValue }) => {
    try {
      const response = await getAppointmentHistoryByClient(id);
      return response.data;
    } catch (error: any) {
      return rejectWithValue(error.message);
    }
  }
);
`,
    "src/redux/slices/profileSlice/ProfileSlice.ts": `
import { createSlice } from "@reduxjs/toolkit";
import { getAppointmentHistoryByClientThunk } from "./asyncthunk";

const profileSlice = createSlice({
  name: "profile",
  initialState: { history: [] as any[], loading: false, error: null as string | null },
  reducers: {},
  extraReducers: (builder) => {
    builder
      .addCase(getAppointmentHistoryByClientThunk.pending, (state) => {
        state.loading = true;
      })
      .addCase(getAppointmentHistoryByClientThunk.fulfilled, (state, action) => {
        state.loading = false;
        state.history = action.payload;
      })
      .addCase(getAppointmentHistoryByClientThunk.rejected, (state, action) => {
        state.loading = false;
        state.error = String(action.payload ?? "error");
      });
  },
});

export const selectHistory = (state: any) => state.profile.history;
export default profileSlice.reducer;
`,
    "src/components/profile/historyAppointmentItem/HistoryAppointmentItem.tsx": `
import React from "react";

export interface IHistoryAppointmentItemProps {
  time: string;
  price: number;
  status: string;
  currency: string;
  description: string;
  platform: string;
  data: any;
  worker: string;
  info: string;
  location: string;
  duration: number;
  notes: string;
  cancelled: boolean;
  rating: number;
  customer: string;
  provider: string;
  channel: string;
  reference: string;
  timezone: string;
  badge: string;
}

export const HistoryAppointmentItem = ({
  time,
  price,
  status,
  currency,
  description,
  platform,
  data,
  worker,
  info,
  location,
  duration,
  notes,
  cancelled,
  rating,
  customer,
  provider,
  channel,
  reference,
  timezone,
  badge,
}: IHistoryAppointmentItemProps) => {
  const formatted = \`\${time} \${price} \${currency} \${status} \${description} \${platform} \${worker} \${info} \${location} \${duration} \${notes} \${cancelled} \${rating} \${customer} \${provider} \${channel} \${reference} \${timezone} \${badge}\`;
  return <div>{formatted}{String(data)}</div>;
};
`,
    "src/screens/profileScreens/historyAppointmentsScreen/HistoryAppointmentsScreen.tsx": `
import React from "react";
import { selectHistory } from "../../../redux/slices/profileSlice/ProfileSlice";
import { HistoryAppointmentItem } from "../../../components/profile/historyAppointmentItem/HistoryAppointmentItem";

export const HistoryAppointmentsScreen = () => {
  const history = selectHistory({ profile: { history: [] } });
  return (
    <div>
      {history.map((item: any, index: number) => (
        <HistoryAppointmentItem key={index} {...item} />
      ))}
    </div>
  );
};
`,
    "src/screens/profileScreens/informationScreen/InformationScreen.tsx": `
import React from "react";
import { getAppointmentHistoryByClientThunk } from "../../../redux/slices/profileSlice/asyncthunk";

export const InformationScreen = ({ navigation, dispatch, clientView }: any) => {
  const openHistory = () => {
    navigation.navigate("historyAppointmentsScreen");
    dispatch(getAppointmentHistoryByClientThunk(clientView.id));
  };
  return <button onClick={openHistory}>History</button>;
};
`,
    "src/safety/adversarialBindings.ts": `
import { smartAxios } from "../axios/axios";
import { dupClient } from "./ambiguousBarrel";

export function shadowedCall(smartAxios: { get: (u: string) => void }) {
  return smartAxios.get("/shadowed");
}

export function ambiguousCall() {
  return dupClient.get("/ambiguous");
}

export function nonImportedExternal() {
  return (globalThis as any).externalSdk.get("/external");
}

export function directValidUse() {
  return smartAxios.post("/valid");
}
`,
    "src/safety/dupA.ts": `export const dupClient = { send: () => "a" };`,
    "src/safety/dupB.ts": `export const dupClient = { send: () => "b" };`,
    "src/safety/ambiguousBarrel.ts": `
export * from "./dupA";
export * from "./dupB";
`,
  });
}

function buildBillingFixture(root) {
  writeTree(root, {
    "package.json": JSON.stringify({
      name: "billing-fixture",
      version: "1.0.0",
      dependencies: { axios: "^1.7.0", "@reduxjs/toolkit": "^2.2.0", react: "^19.0.0" },
    }, null, 2),
    "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2020", module: "ESNext", jsx: "react-jsx" } }, null, 2),
    "src/http/sessionRefresh.ts": `
import axios from "axios";
let bearerToken = "";
export const getBillingToken = () => bearerToken;
export const renewBillingSession = async () => {
  const res = await axios.post("/v2/session/renew");
  bearerToken = res.data.token;
  return bearerToken;
};
`,
    "src/http/billingClient.ts": `
import axios from "axios";
import { getBillingToken, renewBillingSession } from "./sessionRefresh";

export const billingClient = axios.create({ baseURL: "/api" });

billingClient.interceptors.request.use((config) => {
  const token = getBillingToken();
  if (token) config.headers.Authorization = \`Bearer \${token}\`;
  return config;
});

let refreshingPromise: Promise<string> | null = null;
billingClient.interceptors.response.use(
  (res) => res,
  async (err) => {
    const origReq = err.config;
    if (err.response?.status !== 401 || origReq._retried) {
      return Promise.reject(err);
    }
    origReq._retried = true;
    if (!refreshingPromise) {
      refreshingPromise = renewBillingSession().finally(() => { refreshingPromise = null; });
    }
    return refreshingPromise.then((token) => {
      origReq.headers.Authorization = \`Bearer \${token}\`;
      return billingClient(origReq);
    });
  }
);
`,
    "src/http/billingApi.ts": `
import { billingClient } from "./billingClient";

export const fetchCustomerInvoices = (accountId: string) => {
  return billingClient.get(\`/v2/accounts/\${accountId}/invoices\`);
};

export const calculateProratedDiscount = (daysRemaining: number, monthlyRate: number) => {
  const proratedFactor = daysRemaining / 30;
  return Number((monthlyRate * proratedFactor).toFixed(2));
};
`,
    "src/store/billing/billingThunks.ts": `
import { createAsyncThunk } from "@reduxjs/toolkit";
import { fetchCustomerInvoices } from "../../http/billingApi";

export const loadCustomerInvoicesThunk = createAsyncThunk(
  "billing/loadCustomerInvoices",
  async (accountId: string) => {
    const response = await fetchCustomerInvoices(accountId);
    return response.data;
  }
);
`,
    "src/store/billing/billingSlice.ts": `
import { createSlice } from "@reduxjs/toolkit";
import { loadCustomerInvoicesThunk } from "./billingThunks";

const billingSlice = createSlice({
  name: "billing",
  initialState: { invoices: [] as any[], status: "idle" },
  reducers: {},
  extraReducers: (builder) => {
    builder
      .addCase(loadCustomerInvoicesThunk.pending, (state) => {
        state.status = "loading";
      })
      .addCase(loadCustomerInvoicesThunk.fulfilled, (state, action) => {
        state.status = "ready";
        state.invoices = action.payload;
      });
  },
});

export const selectCustomerInvoices = (state: any) => state.billing.invoices;
export default billingSlice.reducer;
`,
    "src/components/billing/invoiceLineItem/InvoiceLineItem.tsx": `
import React from "react";

export interface IInvoiceLineItemProps {
  subtotal: number;
  taxRate: number;
  discount: number;
  sku: string;
  quantity: number;
  unitCost: number;
  currencyCode: string;
  lineNote: string;
  category: string;
  period: string;
  ledgerCode: string;
  costCenter: string;
  vatExempt: boolean;
  poNumber: string;
  invoiceDate: string;
  dueDate: string;
  merchant: string;
  department: string;
  projectTag: string;
  region: string;
}

export const InvoiceLineItem = ({
  subtotal, taxRate, discount, sku, quantity, unitCost, currencyCode, lineNote,
  category, period, ledgerCode, costCenter, vatExempt, poNumber, invoiceDate,
  dueDate, merchant, department, projectTag, region,
}: IInvoiceLineItemProps) => {
  return <div>{subtotal}{taxRate}{discount}{sku}{quantity}{unitCost}{currencyCode}{lineNote}{category}{period}{ledgerCode}{costCenter}{String(vatExempt)}{poNumber}{invoiceDate}{dueDate}{merchant}{department}{projectTag}{region}</div>;
};
`,
    "src/screens/billing/InvoiceHistoryScreen.tsx": `
import React from "react";
import { selectCustomerInvoices } from "../../store/billing/billingSlice";
import { InvoiceLineItem } from "../../components/billing/invoiceLineItem/InvoiceLineItem";

export const InvoiceHistoryScreen = () => {
  const invoices = selectCustomerInvoices({ billing: { invoices: [] } });
  return <div>{invoices.map((inv: any, i: number) => <InvoiceLineItem key={i} {...inv} />)}</div>;
};
`,
    "src/screens/billing/LedgerSummaryScreen.tsx": `
import React from "react";
import { loadCustomerInvoicesThunk } from "../../store/billing/billingThunks";

export const LedgerSummaryScreen = ({ dispatch, navigation, accountId }: any) => {
  const onOpenInvoices = () => {
    navigation.navigate("invoiceHistoryScreen");
    dispatch(loadCustomerInvoicesThunk(accountId));
  };
  return <button onClick={onOpenInvoices}>Invoices</button>;
};
`,
  });
}

function wrapNativeCounter() {
  let calls = 0;
  const originals = {};
  for (const key of Object.keys(core)) {
    if (typeof core[key] === "function" && !key.startsWith("is") && key !== "getCoreLoadError") {
      originals[key] = core[key];
      core[key] = (...args) => {
        calls++;
        return originals[key](...args);
      };
    }
  }
  return {
    reset: () => { calls = 0; },
    get: () => calls,
    restore: () => { for (const [k, v] of Object.entries(originals)) core[k] = v; },
  };
}

async function inspectRefs(canonicalRoot) {
  const files = await core.listFilesCursor(canonicalRoot, { afterFileId: 0, limit: 200 });
  const byPath = new Map(files.map((f) => [f.relativePath, f.fileId]));
  const out = {};
  for (const [rel, fid] of byPath) {
    const refs = await core.queryOutgoingReferences(canonicalRoot, fid, { limit: 200 });
    out[rel] = refs.map((r) => ({
      line: r.line,
      from: r.fromSymbolName,
      refKind: r.refKind,
      qualifier: r.qualifierName,
      sourceName: r.sourceName,
      target: r.targetSymbolName,
      status: r.resolutionStatus,
      reason: r.resolutionReason,
      provenance: r.provenance,
      targetResolutionKind: r.targetResolutionKind,
    }));
  }
  return out;
}

async function runQueryMetrics(queryService, projectId, spec, nativeCounter) {
  nativeCounter.reset();
  const cpuBefore = process.cpuUsage();
  const t0 = performance.now();
  const resp = spec.view === "navigation"
    ? await queryService.navigate({ projectId, query: spec.query, maxTokens: spec.maxTokens ?? 3500 })
    : await queryService.buildContext({ projectId, query: spec.query, maxTokens: spec.maxTokens ?? 4000, maxExcerpts: spec.maxExcerpts ?? 8 });
  const latencyMs = Number((performance.now() - t0).toFixed(2));
  const cpuDelta = process.cpuUsage(cpuBefore);
  const cpuMs = Number(((cpuDelta.user + cpuDelta.system) / 1000).toFixed(2));
  const nativeCalls = nativeCounter.get();

  const firstPageBytes = Buffer.byteLength(JSON.stringify(resp), "utf8");
  const isNav = spec.view === "navigation";
  const body = isNav ? resp.navigation : resp.contextPack;

  const files = (isNav ? body.files : body.relevantFiles) ?? [];
  const filePaths = files.map((f) => f.relativePath);
  const symbols = (isNav ? body.symbols : (body.units ?? []).filter((u) => u.entityType === "symbol")) ?? [];
  const relationships = body.relationships ?? [];
  const verifiedRels = relationships.filter((r) => Boolean(r.verifiedSite));
  const excerpts = isNav ? (body.sourceRanges ?? []) : (body.excerpts ?? []);
  const excerptPaths = [...new Set(excerpts.map((e) => e.relativePath))];
  const fw = isNav ? (body.transportEvidence ?? null) : (body.frameworkEvidence ?? null);
  const fwEvidence = isNav ? [] : (fw?.evidence ?? []);
  const fwRetryEvidence = isNav ? (fw?.retrySites ?? []) : fwEvidence.filter((e) => e.facet === "retry_calls");
  const fwInterceptorEvidence = isNav
    ? (fw?.interceptors ?? [])
    : fwEvidence.filter((e) => e.facet === "request_interceptors" || e.facet === "response_interceptors");
  const fwServiceLinks = isNav
    ? (fw?.linkedServiceCalls ?? [])
    : fwEvidence.filter((e) => e.kind === "service_transport_callsite");
  const fwDirectRetries = isNav
    ? fwRetryEvidence.filter((e) => Boolean(e.directCallable))
    : fwRetryEvidence.filter((e) => Boolean(e.details?.directCallable));
  const fwNestedRetries = isNav
    ? fwRetryEvidence.filter((e) => Boolean(e.nestedCallback))
    : fwRetryEvidence.filter((e) => Boolean(e.details?.nestedCallback));

  // Follow continuation if present to measure cumulative delivery
  let cumulativeBytes = firstPageBytes;
  let continuationPages = 0;
  let cursor = body.continuation?.cursor ?? null;
  const cumulativeFiles = new Set(filePaths);
  const cumulativeVerifiedRels = new Set(verifiedRels.map((r) => r.edgeId));
  while (cursor && continuationPages < 5) {
    const page = await queryService.continueEvidence({ projectId, cursor, maxTokens: spec.maxTokens ?? 3500 });
    continuationPages++;
    cumulativeBytes += Buffer.byteLength(JSON.stringify(page), "utf8");
    for (const ev of page.evidence ?? []) {
      if (ev.kind === "files" && ev.item?.relativePath) cumulativeFiles.add(ev.item.relativePath);
      if (ev.kind === "relationships" && ev.item?.verifiedSite) cumulativeVerifiedRels.add(ev.item.edgeId);
    }
    cursor = page.nextCursor ?? null;
  }

  // Compute recall against expected files
  const expectedFiles = spec.expectedFiles ?? [];
  const hitsFirstPage = expectedFiles.filter((p) => filePaths.includes(p));
  const hitsCumulative = expectedFiles.filter((p) => cumulativeFiles.has(p));
  const expectedSymbols = spec.expectedSymbols ?? [];
  const symbolNames = symbols.map((s) => s.name ?? s.title).filter(Boolean);
  const searchSymbolNames = [];
  const symbolHits = expectedSymbols.filter((name) => symbolNames.includes(name));

  const sufficiency = isNav ? body.coverage?.sufficiency : body.evidenceCoverage?.sufficiency;
  const obligations = isNav ? body.coverage?.taskEvidence?.obligations : body.evidenceCoverage?.obligations;

  // Also check searchKnowledge directly for FTS candidate diversity
  const searchRes = await queryService.searchKnowledge({ projectId, query: spec.query, limit: 15 });
  const topSearch = searchRes.candidates ?? [];
  const searchFiles = new Set(topSearch.map((c) => c.relativePath).filter(Boolean));
  const searchMaxPerFile = Math.max(
    0,
    ...Object.values(
      topSearch.reduce((acc, c) => {
        const k = c.relativePath || "(none)";
        acc[k] = (acc[k] || 0) + 1;
        return acc;
      }, {})
    )
  );
  const searchExpectedHits = expectedFiles.filter((p) => searchFiles.has(p));
  for (const c of topSearch) {
    if (c.unitType === "symbol" && c.title) searchSymbolNames.push(c.title);
  }
  const searchSymbolHits = expectedSymbols.filter((name) => searchSymbolNames.includes(name));

  return {
    id: spec.id,
    view: spec.view,
    latencyMs,
    cpuMs,
    nativeCalls,
    firstPageBytes,
    firstPageEstTokens: Math.ceil(firstPageBytes / 4),
    cumulativeBytes,
    cumulativeEstTokens: Math.ceil(cumulativeBytes / 4),
    continuationAvailable: Boolean(body.continuation?.cursor),
    continuationOmittedCount: body.continuation?.omittedCount ?? 0,
    continuationPages,
    searchCandidateCount: topSearch.length,
    searchDistinctFiles: searchFiles.size,
    searchMaxPerFile,
    searchFileRecall: expectedFiles.length ? `${searchExpectedHits.length}/${expectedFiles.length}` : "n/a",
    searchMissingFiles: expectedFiles.filter((p) => !searchFiles.has(p)),
    firstPageFileRecall: expectedFiles.length ? `${hitsFirstPage.length}/${expectedFiles.length}` : "n/a",
    cumulativeFileRecall: expectedFiles.length ? `${hitsCumulative.length}/${expectedFiles.length}` : "n/a",
    expectedSymbolRecall: expectedSymbols.length ? `${symbolHits.length}/${expectedSymbols.length}` : "n/a",
    searchSymbolRecall: expectedSymbols.length ? `${searchSymbolHits.length}/${expectedSymbols.length}` : "n/a",
    missingFilesFirstPage: expectedFiles.filter((p) => !filePaths.includes(p)),
    deliveredFiles: filePaths,
    deliveredSymbolCount: symbols.length,
    deliveredExcerptCount: excerpts.length,
    excerptPaths,
    totalRelationships: relationships.length,
    verifiedRelationships: verifiedRels.length,
    verifiedRelSummaries: verifiedRels.map((r) => `${r.edgeType}:${r.verifiedSite.source.relativePath}:${r.verifiedSite.source.name}->${r.verifiedSite.target.relativePath}:${r.verifiedSite.target.name}`),
    frameworkAxiosDetected: isNav ? Boolean(fw) : Boolean(fw?.detected),
    frameworkInterceptorCount: fwInterceptorEvidence.length,
    frameworkRetryCount: fwRetryEvidence.length,
    frameworkDirectRetryCount: fwDirectRetries.length,
    frameworkNestedRetryCount: fwNestedRetries.length,
    frameworkServiceLinkCount: fwServiceLinks.length,
    sufficiencyStatus: sufficiency?.status ?? null,
    requiredSatisfied: sufficiency ? `${sufficiency.requiredSatisfied ?? "?"}/${sufficiency.requiredTotal ?? "?"}` : null,
    obligationKinds: Array.isArray(obligations) ? obligations.map((o) => `${o.kind}:${o.status}`) : null,
  };
}

async function evaluateFixture(name, builderFn, tasks, nativeCounter) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `ct-h1-${name}-`));
  const projDir = path.join(base, "project");
  const dataDir = path.join(base, "data");
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  builderFn(projDir);

  const lifecycle = new ProjectLifecycleController({ dataDir, watch: false });
  try {
    const handle = await lifecycle.openProject(projDir, undefined, { dataDir, watch: false });
    await handle.startupPromise;
    await lifecycle.pipelineManager.waitForProjectIdle(handle.canonicalRoot);
    const status = lifecycle.pipelineManager.getProjectPipelineStatus(handle.canonicalRoot);
    const projectId = status.projectId;
    const queryService = new ProjectQueryService(lifecycle);

    const refs = await inspectRefs(handle.canonicalRoot);
    const results = [];
    for (const task of tasks) {
      results.push(await runQueryMetrics(queryService, projectId, task, nativeCounter));
    }
    return { name, refs, results };
  } finally {
    await lifecycle.shutdown().catch(() => {});
    fs.rmSync(base, { recursive: true, force: true });
  }
}

(async () => {
  const nativeCounter = wrapNativeCounter();
  try {
    const appointmentTasks = [
      {
        id: "appt_workflow_nav",
        view: "navigation",
        query: "Trace how client appointment history is loaded from the UI screen through Redux, service call, HTTP transport interceptors, and rendered",
        expectedFiles: [
          "src/screens/profileScreens/informationScreen/InformationScreen.tsx",
          "src/screens/profileScreens/historyAppointmentsScreen/HistoryAppointmentsScreen.tsx",
          "src/redux/slices/profileSlice/asyncthunk.ts",
          "src/redux/slices/profileSlice/ProfileSlice.ts",
          "src/axios/services/profileService.ts",
          "src/axios/endpints/profileEndpoints.ts",
          "src/axios/axios.ts",
        ],
      },
      {
        id: "appt_workflow_pack",
        view: "contextPack",
        query: "Trace how client appointment history is loaded from the UI screen through Redux, service call, HTTP transport interceptors, and rendered",
        expectedFiles: [
          "src/screens/profileScreens/informationScreen/InformationScreen.tsx",
          "src/screens/profileScreens/historyAppointmentsScreen/HistoryAppointmentsScreen.tsx",
          "src/redux/slices/profileSlice/asyncthunk.ts",
          "src/redux/slices/profileSlice/ProfileSlice.ts",
          "src/axios/services/profileService.ts",
          "src/axios/endpints/profileEndpoints.ts",
          "src/axios/axios.ts",
        ],
      },
      {
        id: "appt_short_fts",
        view: "navigation",
        query: "appointment history",
        expectedFiles: [
          "src/screens/profileScreens/historyAppointmentsScreen/HistoryAppointmentsScreen.tsx",
          "src/redux/slices/profileSlice/asyncthunk.ts",
          "src/axios/services/profileService.ts",
          "src/axios/endpints/profileEndpoints.ts",
        ],
      },
      {
        id: "appt_local_param_exact",
        view: "navigation",
        query: "Locate bookingWindowHours",
        expectedFiles: ["src/axios/services/profileService.ts"],
        expectedSymbols: ["bookingWindowHours"],
      },
      {
        id: "appt_local_param_nl",
        view: "navigation",
        query: "How is bookingWindowHours used for cancellation fee?",
        expectedFiles: ["src/axios/services/profileService.ts"],
        expectedSymbols: ["bookingWindowHours"],
      },
    ];

    const billingTasks = [
      {
        id: "billing_workflow_nav",
        view: "navigation",
        query: "Trace how customer invoice history is loaded from the billing screen through Redux, API service, Axios retry interceptors, and displayed",
        expectedFiles: [
          "src/screens/billing/LedgerSummaryScreen.tsx",
          "src/screens/billing/InvoiceHistoryScreen.tsx",
          "src/store/billing/billingThunks.ts",
          "src/store/billing/billingSlice.ts",
          "src/http/billingApi.ts",
          "src/http/billingClient.ts",
        ],
      },
      {
        id: "billing_workflow_pack",
        view: "contextPack",
        query: "Trace how customer invoice history is loaded from the billing screen through Redux, API service, Axios retry interceptors, and displayed",
        expectedFiles: [
          "src/screens/billing/LedgerSummaryScreen.tsx",
          "src/screens/billing/InvoiceHistoryScreen.tsx",
          "src/store/billing/billingThunks.ts",
          "src/store/billing/billingSlice.ts",
          "src/http/billingApi.ts",
          "src/http/billingClient.ts",
        ],
      },
      {
        id: "billing_short_fts",
        view: "navigation",
        query: "invoice line item history",
        expectedFiles: [
          "src/screens/billing/InvoiceHistoryScreen.tsx",
          "src/store/billing/billingThunks.ts",
          "src/http/billingApi.ts",
        ],
      },
      {
        id: "billing_exact_locate",
        view: "navigation",
        query: "Locate fetchCustomerInvoices",
        expectedFiles: ["src/http/billingApi.ts"],
        expectedSymbols: ["fetchCustomerInvoices"],
      },
      {
        id: "billing_local_exact",
        view: "navigation",
        query: "Locate proratedFactor",
        expectedFiles: ["src/http/billingApi.ts"],
        expectedSymbols: ["proratedFactor"],
      },
      {
        id: "billing_local_nl",
        view: "navigation",
        query: "How is proratedFactor calculated for invoice discount?",
        expectedFiles: ["src/http/billingApi.ts"],
        expectedSymbols: ["proratedFactor"],
      },
    ];

    const appt = await evaluateFixture("appt", buildAppointmentFixture, appointmentTasks, nativeCounter);
    const billing = await evaluateFixture("billing", buildBillingFixture, billingTasks, nativeCounter);

    console.log(JSON.stringify({ label, serverDist, fixtures: [appt, billing] }, null, 2));
  } finally {
    nativeCounter.restore();
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
