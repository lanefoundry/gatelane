import { useState, useEffect } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { CapturesPage } from "./pages/Captures";
import { DatasetsPage } from "./pages/Datasets";
import { ReplayRunsPage } from "./pages/ReplayRuns";
import { PromotionsPage } from "./pages/Promotions";
import { CanaryPage } from "./pages/Canary";
import { ScanPage } from "./pages/Scan";
import { AuditLogPage } from "./pages/AuditLog";
import { TracesPage } from "./pages/Traces";
import { TraceDetailPage } from "./pages/TraceDetail";
import { SessionsPage, SessionDetailPage } from "./pages/Sessions";
import { ScoresPage } from "./pages/Scores";
import { MetricsPage } from "./pages/Metrics";
import { EvalDatasetsPage, EvalDatasetDetailPage } from "./pages/EvalDatasets";
import { AnnotationQueuesPage, QueueDetailPage } from "./pages/Annotation";
import { EvaluatorsPage } from "./pages/Evaluators";
import { ModelPricesPage } from "./pages/ModelPrices";
import { PromptAutomationsPage } from "./pages/PromptAutomations";
import { DashboardsPage, DashboardDetailPage } from "./pages/Dashboards";
import { AlertsPage } from "./pages/Alerts";
import { UsersPage, UserDetailPage } from "./pages/Users";
import { PromptsPage, PromptDetailPage } from "./pages/Prompts";
import { PlaygroundPage } from "./pages/Playground";
import { ProjectsPage } from "./pages/Projects";
import { ErrorBoundary } from "./components/ErrorBoundary";

const queryClient = new QueryClient({
  defaultOptions: { queries: { refetchOnWindowFocus: false, retry: 1 } },
});

function Router() {
  const [hash, setHash] = useState(window.location.hash || "#traces");

  useEffect(() => {
    const onHashChange = () => setHash(window.location.hash || "#traces");
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  // Routes with a parameter or query: #trace/<id>, #session/<id>, #traces?sessionId=...
  const [path = "", rawQuery = ""] = hash.split("?", 2);
  if (path.startsWith("#trace/")) return <TraceDetailPage key={path} id={decodeURIComponent(path.slice(7))} />;
  if (path.startsWith("#user/")) return <UserDetailPage key={path} id={decodeURIComponent(path.slice(6))} />;
  if (path.startsWith("#dashboard/")) return <DashboardDetailPage key={path} id={decodeURIComponent(path.slice(11))} />;
  if (path.startsWith("#session/")) return <SessionDetailPage key={path} id={decodeURIComponent(path.slice(9))} />;
  if (path.startsWith("#eval-dataset/")) return <EvalDatasetDetailPage key={path} name={decodeURIComponent(path.slice(14))} />;
  if (path.startsWith("#prompt/")) return <PromptDetailPage key={path} name={decodeURIComponent(path.slice(8))} />;
  if (path.startsWith("#queue/")) return <QueueDetailPage key={path} id={decodeURIComponent(path.slice(7))} />;
  if (path === "#playground") return <PlaygroundPage key={hash} query={new URLSearchParams(rawQuery)} />;
  if (path === "#traces") return <TracesPage key={hash} query={new URLSearchParams(rawQuery)} />;

  switch (path) {
    case "#sessions": return <SessionsPage />;
    case "#users": return <UsersPage />;
    case "#metrics": return <MetricsPage />;
    case "#dashboards": return <DashboardsPage />;
    case "#alerts": return <AlertsPage />;
    case "#scores": return <ScoresPage />;
    case "#eval-datasets": return <EvalDatasetsPage />;
    case "#annotation": return <AnnotationQueuesPage />;
    case "#evaluators": return <EvaluatorsPage />;
    case "#prompts": return <PromptsPage />;
    case "#model-prices": return <ModelPricesPage />;
    case "#prompt-automations": return <PromptAutomationsPage />;
    case "#captures": return <CapturesPage />;
    case "#datasets": return <DatasetsPage />;
    case "#replay-runs": return <ReplayRunsPage />;
    case "#promotions": return <PromotionsPage />;
    case "#canary": return <CanaryPage />;
    case "#scan": return <ScanPage />;
    case "#audit-log": return <AuditLogPage />;
    case "#projects": return <ProjectsPage />;
    default: return <TracesPage query={new URLSearchParams()} />;
  }
}

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <ErrorBoundary>
        <Router />
      </ErrorBoundary>
    </QueryClientProvider>
  );
}
