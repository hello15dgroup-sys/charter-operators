import { Router, type Response } from 'express';
import { requireOperatorAuth, sendError, sendSuccess, type AuthenticatedRequest } from '../auth.ts';
import { store } from '../store.ts';
import { assessMissionIntelligence, getMissionIntelligenceHistory } from '../services/missionIntelligence.ts';

export const missionIntelligenceRouter = Router();
missionIntelligenceRouter.use(requireOperatorAuth);

missionIntelligenceRouter.post('/:mission_reference/assess', async (req: AuthenticatedRequest, res: Response) => {
  const auth = req.auth!;
  const mission = store.missions.find((item) =>
    (item.id === req.params.mission_reference || item.mission_reference === req.params.mission_reference) &&
    item.organisation_id === auth.organisationId,
  );
  if (!mission) {
    sendError(res, 404, 'MISSION_NOT_FOUND', 'Mission not found in this operator workspace.', req.requestId);
    return;
  }

  const requestedAircraftId = String(req.body?.aircraft_id || mission.assigned_aircraft_id || '');
  if (!requestedAircraftId) {
    sendError(res, 400, 'AIRCRAFT_REQUIRED', 'Select the aircraft proposed for this mission before running Mission Intelligence.', req.requestId);
    return;
  }
  const aircraft = store.aircraft.find((item) =>
    (item.id === requestedAircraftId || item.uuid === requestedAircraftId) &&
    item.organisation_id === auth.organisationId,
  );
  if (!aircraft) {
    sendError(res, 404, 'AIRCRAFT_NOT_FOUND', 'The selected aircraft was not found in this operator workspace.', req.requestId);
    return;
  }

  try {
    const result = await assessMissionIntelligence({
      organisationId: auth.organisationId,
      actorId: auth.userId,
      requestId: req.requestId || crypto.randomUUID(),
      mission,
      aircraft,
    });
    sendSuccess(res, 200, result, req.requestId);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Mission Intelligence assessment failed.';
    console.error('[15D OCC] Mission Intelligence assessment failed.', { mission: mission.id, requestId: req.requestId, message });
    const code = message.startsWith('DURABLE_') ? 'MISSION_INTELLIGENCE_STORAGE_UNAVAILABLE'
      : message.startsWith('MISSION_OPERATIONS_LOG_PERSIST_FAILED') ? 'MISSION_OPERATIONS_LOG_PERSIST_FAILED'
      : 'MISSION_INTELLIGENCE_ASSESSMENT_FAILED';
    sendError(res, 503, code, 'Mission Intelligence could not complete and durably record this assessment. No readiness conclusion has been issued.', req.requestId);
  }
});

missionIntelligenceRouter.get('/:mission_reference/history', async (req: AuthenticatedRequest, res: Response) => {
  const auth = req.auth!;
  const mission = store.missions.find((item) =>
    (item.id === req.params.mission_reference || item.mission_reference === req.params.mission_reference) &&
    item.organisation_id === auth.organisationId,
  );
  if (!mission) {
    sendError(res, 404, 'MISSION_NOT_FOUND', 'Mission not found in this operator workspace.', req.requestId);
    return;
  }
  try {
    const history = await getMissionIntelligenceHistory({
      organisationId: auth.organisationId,
      missionId: mission.id,
      limit: Number(req.query.limit || 50),
    });
    sendSuccess(res, 200, history, req.requestId);
  } catch {
    sendError(res, 503, 'MISSION_INTELLIGENCE_HISTORY_UNAVAILABLE', 'Mission Intelligence history is temporarily unavailable.', req.requestId);
  }
});
