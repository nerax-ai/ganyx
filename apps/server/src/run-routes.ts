import { createRoute, z } from '@hono/zod-openapi';
import { streamSSE } from 'hono/streaming';
import { type Run, type RunEvent, answerRunInteractionSchema, createRunSchema, runSchema, sessionSchema, pageQuerySchema, decisionPolicySchema, pageSchema } from '@ganyx/contracts';
import type { Platform } from './platform';
import { assertHistory } from './applications';
import { activityQuerySchema, activitySchema, runStatusSchema } from '@ganyx/contracts';
import { ApiError } from './errors';
import { userHeader, idParams, input, json, responses, type ApiApp } from './http';

// Machine grants may observe progress, not the human gate or its answers.
// Keep the original event sequence for resumable SSE and the owner audit trail.
function runView(run: Run, delegated: boolean): Run {
  return delegated && run.interaction ? { ...run, interaction: undefined } : run;
}
function eventView(event: RunEvent, delegated: boolean): RunEvent {
  if (!delegated) return event;
  // Cortx also emits native requests/answers and the tool arguments before approval.
  const privateEvent = event.type.startsWith('interaction_') ||
    ['user_request', 'user_question', 'user_answer', 'tool_use'].includes(event.type);
  return privateEvent ? { ...event, data: {} } : event;
}

export function registerRunRoutes(app: ApiApp, platform: Platform) {
  const streams = new Map<string, number>();
  const ownedRun = (auth: import('./auth').AuthContext, id: string, user?:string) => {
    const run = platform.runs.get(auth.user.id, id);
    assertHistory(auth.grant,run,user);
    return runView(run, !!auth.grant);
  };
  app.openapi(createRoute({ method: 'get', path: '/v1/decision-policy', operationId: 'getDecisionPolicy', tags: ['Runs'],
    responses: responses(decisionPolicySchema) }), c => c.json(platform.invocations.policy, 200));
  app.openapi(createRoute({ method: 'post', path: '/v1/runs', operationId: 'createRun', tags: ['Runs'],
    request: { body: input(createRunSchema), headers: z.object({ 'idempotency-key': z.string().max(128).optional() }) },
    responses: { ...responses(runSchema), 202: { description: 'Accepted; use the returned id to query or subscribe to events', ...json(runSchema) } } }), async c => {
    const auth = c.get('auth'), value = c.req.valid('json');
    const run = await platform.invocations.invoke(auth, value, c.req.valid('header')['idempotency-key'], c.req.raw.signal);
    const result = value.waitMs ? await platform.runs.wait(auth.user.id, run.id, value.waitMs) : run;
    c.header('location', `/v1/runs/${run.id}`);
    return c.json(runView(result, !!auth.grant), ['queued', 'running'].includes(result.status) ? 202 : 200);
  });
  app.openapi(createRoute({ method: 'get', path: '/v1/runs', operationId: 'listRuns', tags: ['Runs'],
    request: { headers:userHeader, query: pageQuerySchema.extend({
      sessionId:z.string().max(128).optional(),applicationId:z.string().uuid().optional(),instanceId:z.string().max(128).optional(),
      runId:z.string().max(128).optional(),agentId:z.string().max(128).optional(),status:runStatusSchema.optional(),
      source:z.enum(['personal','application','api','channel']).optional(),from:z.coerce.number().int().nonnegative().optional(),to:z.coerce.number().int().nonnegative().optional()
    }) },
    responses: responses(pageSchema(runSchema)) }), c => {
    const auth = c.get('auth');
    const page = platform.runs.page(auth.user.id, c.req.valid('query'), auth.grant, c.req.header('x-ganyx-user'));
    return c.json(auth.grant ? { ...page, items: page.items.map(run => runView(run, true)) } : page, 200);
  });
  app.openapi(createRoute({ method: 'get', path: '/v1/runs/{id}', operationId: 'getRun', tags: ['Runs'],
    request: { params: idParams, headers:userHeader }, responses: responses(runSchema) }), c => c.json(ownedRun(c.get('auth'), c.req.valid('param').id,c.req.header('x-ganyx-user')), 200));
  app.openapi(createRoute({ method: 'post', path: '/v1/runs/{id}/cancel', operationId: 'cancelRun', tags: ['Runs'],
    request: { params: idParams, headers:userHeader }, responses: responses(runSchema) }), async c => {
    const auth = c.get('auth'), id = c.req.valid('param').id;
    ownedRun(auth, id,c.req.header('x-ganyx-user'));
    return c.json(runView(await platform.runs.cancel(auth.user.id, id), !!auth.grant), 200);
  });
  app.openapi(createRoute({ method: 'post', path: '/v1/runs/{id}/answer', operationId: 'answerRunInteraction', tags: ['Runs'],
    request: { params: idParams, body: input(answerRunInteractionSchema) }, responses: responses(runSchema) }), async c => {
    const auth = c.get('auth');
    if (auth.grant) throw new ApiError('human_session_required', 403, 'Human interaction requires the user’s own login session; application tokens and bots cannot approve');
    const current = platform.auth.resolve(auth.token, auth.method), id = c.req.valid('param').id;
    ownedRun(current, id,c.req.header('x-ganyx-user'));
    return c.json(await platform.runs.answerInteraction(current.user.id, id, c.req.valid('json')), 200);
  });
  app.openapi(createRoute({ method: 'get', path: '/v1/runs/{id}/events', operationId: 'streamRunEvents', tags: ['Runs'],
    request: { params: idParams, query: z.object({ after: z.coerce.number().int().min(0).max(4096).optional() }),
      headers: userHeader.extend({ 'last-event-id': z.string().regex(/^\d{1,4}$/).optional() }) },
    responses: { ...responses(runSchema), 200: { description: 'Persistent event SSE; id is the sequence number. Replay with after or Last-Event-ID. Disconnecting does not cancel the run.', content: { 'text/event-stream': { schema: z.string() } } } } }), c => {
    const auth = c.get('auth'), id = c.req.valid('param').id;
    ownedRun(auth, id,c.req.header('x-ganyx-user'));
    let after = c.req.valid('query').after ?? Number(c.req.valid('header')['last-event-id'] ?? 0);
    if (after > platform.runs.eventCursor(auth.user.id, id)) throw new ApiError('invalid_event_cursor', 400, 'Event cursor exceeds the latest sequence number for this run');
    const count = streams.get(auth.user.id) ?? 0;
    if (count >= 8 || [...streams.values()].reduce((sum, value) => sum + value, 0) >= 256) throw new ApiError('stream_limit', 429, 'Event subscription limit reached');
    streams.set(auth.user.id, count + 1);
    c.header('x-accel-buffering', 'no');
    return streamSSE(c, async stream => {
      let heartbeat = Date.now();
      try {
        while (!stream.aborted) {
          const current = platform.auth.resolve(auth.token, auth.method);
          const run = ownedRun(current, id,c.req.header('x-ganyx-user'));
          let batch;
          do {
            ownedRun(platform.auth.resolve(auth.token, auth.method), id,c.req.header('x-ganyx-user'));
            batch = platform.runs.events(auth.user.id, id, after, 128);
            for (const event of batch) {
              if (stream.aborted) break;
              await stream.writeSSE({ id: String(event.sequence), event: event.type, data: JSON.stringify(eventView(event, !!current.grant)) });
              after = event.sequence;
            }
          } while (!stream.aborted && batch.length === 128);
          if (!['queued', 'running'].includes(run.status)) break;
          if (Date.now() - heartbeat > 15_000) { await stream.write(': keepalive\n\n'); heartbeat = Date.now(); }
          await stream.sleep(50);
        }
      } catch (error) {
        if (!stream.aborted && error instanceof ApiError) await stream.writeSSE({ event: 'subscription_error', data: JSON.stringify({ error: { code: error.code, message: error.message } }) });
      } finally {
        const remaining = (streams.get(auth.user.id) ?? 1) - 1;
        if (remaining) streams.set(auth.user.id, remaining); else streams.delete(auth.user.id);
      }
    });
  });
  app.openapi(createRoute({ method: 'get', path: '/v1/sessions', operationId: 'listSessions', tags: ['Sessions'],
    request: { headers:userHeader, query: pageQuerySchema.extend({ instanceId: z.string().max(128).optional() }) },
    responses: responses(pageSchema(sessionSchema)) }), c => {
    const auth = c.get('auth');
    return c.json(platform.sessions.page(auth.user.id, c.req.valid('query'), auth.grant,c.req.header('x-ganyx-user')), 200);
  });
  app.openapi(createRoute({ method: 'get', path: '/v1/sessions/{id}', operationId: 'getSession', tags: ['Sessions'],
    request: { params: idParams, headers:userHeader }, responses: responses(sessionSchema) }), c => {
    const auth = c.get('auth');
    return c.json(platform.sessions.get(auth.user.id, c.req.valid('param').id, auth.grant,c.req.header('x-ganyx-user')), 200);
  });
  app.openapi(createRoute({method:'get',path:'/v1/activity',operationId:'listSessionActivity',tags:['Sessions'],
    request:{query:activityQuerySchema},responses:responses(pageSchema(activitySchema))}),c=>
    c.json(platform.sessions.activity(c.get('auth').user.id,c.req.valid('query')),200));
  app.openapi(createRoute({method:'patch',path:'/v1/sessions/{id}',operationId:'archiveSession',tags:['Sessions'],
    request:{params:idParams,body:input(z.object({archived:z.boolean()}).strict())},responses:responses(sessionSchema)}),c=>
    c.json(platform.sessions.archive(c.get('auth').user.id,c.req.valid('param').id,c.req.valid('json').archived),200));
  app.openapi(createRoute({ method: 'delete', path: '/v1/sessions/{id}', operationId: 'deleteSession', tags: ['Sessions'],
    request: { params: idParams }, responses: { ...responses(sessionSchema), 204: { description: 'Session and run history deleted; consumed budget is not refunded' } } }), c => {
    platform.sessions.delete(c.get('auth').user.id, c.req.valid('param').id);
    return c.body(null, 204);
  });
}
