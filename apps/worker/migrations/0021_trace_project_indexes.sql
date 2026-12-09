-- Project-scoped trace lookups on observations and scores.
--
-- Queries filtering `project_id = ? AND trace_id = ?` (dataset run stats and
-- comparisons) otherwise pick idx_observations_project_start (project_id only)
-- and walk every observation of the project once per linked trace: with ~40
-- runs x 96 traces that exhausted D1's per-request budget ("D1 DB is overloaded").
CREATE INDEX IF NOT EXISTS idx_observations_project_trace ON observations(project_id, trace_id);
CREATE INDEX IF NOT EXISTS idx_scores_project_trace ON scores(project_id, trace_id);
