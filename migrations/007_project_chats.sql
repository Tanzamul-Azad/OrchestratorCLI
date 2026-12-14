-- Only file legacy chats when the recorded runs identify a single known folder.
WITH evidence AS (
  SELECT session_id, MIN(json_extract(payload, '$.workspace')) AS path
  FROM task_queue WHERE division_id LIKE 'workflow:%' AND json_valid(payload)
  GROUP BY session_id HAVING COUNT(DISTINCT json_extract(payload, '$.workspace')) = 1
)
UPDATE sessions SET workspace_id = (
  SELECT w.id FROM evidence e JOIN workspaces w ON w.path = e.path
  WHERE e.session_id = sessions.id AND w.user_id = sessions.user_id LIMIT 1
) WHERE workspace_id IS NULL AND id IN (SELECT session_id FROM evidence);
CREATE INDEX IF NOT EXISTS idx_project_chats ON sessions(user_id, workspace_id, updated_at DESC);
