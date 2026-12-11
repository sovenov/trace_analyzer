const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {TextDecoder, TextEncoder} = require('node:util');

const root = path.resolve(__dirname, '..');
const source = ['parser.js', 'contracts.js'].map(f => fs.readFileSync(path.join(root, 'js', f), 'utf8')).join('\n');
const epoch = Date.parse('2026-11-09T12:00:00Z');
const iso = ms => new Date(epoch + ms).toISOString();
function record(ms, message, fields = {}){
  return Object.assign({'@timestamp': iso(ms), traceId: 'a'.repeat(32),
    app_id: 'alfagen-langflow', level: 'INFO', message}, fields);
}
function analyze(logs){
  const api = vm.createContext({TextDecoder, TextEncoder});
  vm.runInContext(source, api);
  const built = api.buildTraces([{name: 'sample.json', logs: api.normalizeFile(logs).logs}]);
  return {api, built, trace: built.traces[0]};
}
function model(ms, id, content, fields = {}){
  return record(ms, '[AlfaGen API] Response', Object.assign({message_id: id, model: 'model',
    response_body: JSON.stringify(content), prompt_tokens: 100, completion_tokens: 20, total_tokens: 120,
    operation_start_time: iso(ms - 50), operation_finish_time: iso(ms), operation_duration_ms: 50}, fields));
}
function mcp(ms, phase, span, tool, body, fields = {}){
  return record(ms, '[MCP] ' + phase, Object.assign({span_id: span, operation: tool,
    [phase === 'Request' ? 'body' : 'response_body']: JSON.stringify(body)}, fields));
}
function request(ms, span, n){
  return mcp(ms, 'Request', span, 'lookup', {method: 'tools/call', params: {name: 'lookup', arguments: {n}}});
}
function response(ms, span, text, fields){
  return mcp(ms, 'Response', span, 'lookup', {content: [{type: 'text', text}]}, fields);
}
function alfi(ms, id, children, fields = {}){
  const envelope = {job_id: 'job', event_id: id, session_id: 'flow-session', data: {
    event_type: 'add_message', comod_message_id: 'message',
    metadata: {firstName: 'Test', channelApp: 'TEST'}, value: {type: 'assembly', children}}};
  return record(ms, 'Alfi delivery: sent add_message for job_id=job via kafka', Object.assign({
    'extra.delivery_status': 'sent', 'extra.alfi_payload_json': JSON.stringify(envelope)}, fields));
}
const textNode = text => ({type: 'message', body: {text}});
const toolEvents = trace => trace.events.filter(e => e.kind === 'mcp' || (e.kind === 'mcpwrap' && e.phase === 'in'));

test('gateway evidence preserves recorded arguments and distinguishes missing bodies from empty ones', () => {
  const gateway = (ms, text) => record(ms, 'mcp request: ' + text, {app_id: 'mcp-gateway'});
  const rpc = {jsonrpc: '2.0', id: 7, method: 'tools/call', params: {name: 'lookup', arguments: {ticker: 'TEST'}}};
  const {api, trace} = analyze([gateway(0, '{"method":"tools/list"}'),
    gateway(10, JSON.stringify(rpc)), gateway(20, 'method=tools/call, toolName=summary, clientId=agent')]);
  assert.equal(trace.stats.mcp, 2);
  const calls = api.extractContracts(trace.records).filter(c => c.kind === 'mcp');
  assert.equal(calls.length, 2);
  assert.deepEqual(JSON.parse(calls[0].req.body), rpc);
  assert.deepEqual(JSON.parse(toolEvents(trace)[0].params), rpc.params.arguments);
  assert.equal(calls[1].tool, 'summary');
  assert.equal(calls[1].req.body, undefined);
  assert.equal(calls[1].resp, null);
});

test('MCP contracts pair parallel legacy calls by JSON-RPC id and keep orphan responses visible', () => {
  const wire = (ms, phase, body) => record(ms, '[MCP -> {http}] | ' + phase + ' | lookup | body=' + JSON.stringify(body));
  const ask = id => ({jsonrpc: '2.0', id, method: 'tools/call', params: {name: 'lookup', arguments: {n: id}}});
  const reply = id => ({jsonrpc: '2.0', id, result: {value: id}});
  const {trace, api} = analyze([wire(0, 'Request', ask(1)), wire(1, 'Request', ask(2)),
    wire(2, 'Response', reply(2)), wire(3, 'Response', reply(1)), wire(4, 'Response', reply(3))]);
  const list = api.extractContracts(trace.records).filter(c => c.kind === 'mcp');
  assert.equal(list.length, 3);
  for(const c of list.slice(0, 2)) assert.equal(JSON.parse(c.req.body).id, JSON.parse(c.resp.body).id);
  assert.equal(list[2].req.body, undefined);
  assert.equal(JSON.parse(list[2].resp.body).id, 3);
  const exchanges = toolEvents(trace);
  assert.deepEqual(Array.from(exchanges, e => e.params && JSON.parse(e.params).n), [2, 1, null]);
});

test('structured model response works without Java/REST mirrors and keeps tool arguments, timing and usage', () => {
  const {trace} = analyze([model(100, 'turn', {role: 'assistant', content: 'Reason', tool_calls: [
    {function: {name: 'lookup', arguments: '{"n":2}'}}
  ]})]);
  const e = trace.events.find(e => e.kind === 'llm');
  assert.equal(trace.stats.llm, 1);
  assert.equal(trace.stats.tokens, 120);
  assert.equal(e.calls[0].args, '{"n":2}');
  assert.equal(e.startTs, epoch + 50);
  assert.equal(e.ms, 50);
});

test('complete integration response replaces a truncated mirror with stale usage by messageId', () => {
  const mirror = record(90, 'Answer is ready with messageId=turn: payload { usage { total_tokens { value: 999 } } }',
    {app_id: 'alfagen-java-functions-service'});
  const {trace} = analyze([mirror, model(100, 'turn', {role: 'assistant', content: 'Complete answer'})]);
  assert.equal(trace.stats.llm, 1);
  assert.equal(trace.stats.tokens, 120);
  assert.equal(trace.events.find(e => e.kind === 'llm').content, 'Complete answer');
});

test('identical text from different model calls is not merged across sources', () => {
  const rest = record(80, '[messageId=other] Rest response from LLM: ' + JSON.stringify({
    choices: [{message: {content: 'Same'}}], usage: {prompt_tokens: 100, completion_tokens: 20, total_tokens: 120}
  }), {app_id: 'alfagen-llm-integration-service'});
  const {trace} = analyze([rest, model(100, 'first', {role: 'assistant', content: 'Same'}),
    model(120, 'second', {role: 'assistant', content: 'Same'})]);
  assert.equal(trace.stats.llm, 3);
  assert.equal(trace.stats.tokens, 360);
});

test('integration response retains provider finish_reason and ignores non-model payloads', () => {
  const rest = record(90, '[messageId=turn] Rest response from LLM: ' + JSON.stringify({
    choices: [{message: {content: 'Partial'}, finish_reason: 'length'}]
  }), {app_id: 'alfagen-llm-integration-service'});
  const {trace} = analyze([rest, model(100, 'turn', {role: 'assistant', content: 'Complete'}),
    record(200, '[AlfaGen API] Response', {status_code: 500, response_body: '{"detail":"Unavailable"}'})]);
  assert.equal(trace.stats.llm, 1);
  assert.equal(trace.events.find(e => e.kind === 'llm').finish, 'length');
});

test('parallel calls of one MCP tool match reversed responses by span_id', () => {
  const {trace} = analyze([request(0, 'slow', 1), request(10, 'fast', 2),
    response(50, 'fast', 'two', {operation_duration_ms: 40}),
    response(100, 'slow', 'one', {operation_duration_ms: 100})]);
  const calls = toolEvents(trace);
  assert.equal(calls.length, 2);
  assert.equal(JSON.parse(calls[0].params).n, 2);
  assert.equal(JSON.parse(calls[0].result).content[0].text, 'two');
  assert.equal(calls[0].ms, 40);
  assert.equal(JSON.parse(calls[1].params).n, 1);
  assert.equal(calls[1].startTs, epoch);
});

test('structured MCP response supplies arguments and results once alongside the old tool wrapper', () => {
  const header = JSON.stringify({run_id: 'run', metadata: {server_name: 'server'}});
  const {trace} = analyze([request(0, 'span', 1),
    record(1, '[TOOL] | Request | lookup | headers=' + header + ' | body={"n":1}'),
    response(100, 'span', 'data'),
    record(101, '[TOOL] | Response | lookup | headers=' + header + ' | body=data')]);
  assert.equal(trace.stats.mcp, 1);
  assert.equal(toolEvents(trace).length, 1);
  assert.equal(JSON.parse(toolEvents(trace)[0].params).n, 1);
  assert.ok(toolEvents(trace)[0].result.includes('data'));
});

test('MCP adapter and structured transport remain one call', () => {
  const {trace} = analyze([request(0, 'span', 1),
    record(90, 'TOOL: lookup, PARAMETERS: {"n":1}, DURATION_MS: 90, RESULT: {"value":1}',
      {app_id: 'test-mcp-server'}), response(100, 'span', 'data')]);
  assert.equal(trace.stats.mcp, 1);
  assert.equal(toolEvents(trace)[0].callKey, 'span');
});

test('old and structured MCP transport logs of the same call do not double its count', () => {
  const {trace} = analyze([request(0, 'span', 1),
    record(1, '[MCP -> {http}] | Request | lookup | body={"method":"tools/call","params":{"arguments":{"n":1}}}'),
    response(100, 'span', 'data'),
    record(101, '[MCP -> {http}] | Response | lookup | body={"content":[{"type":"text","text":"data"}]}')]);
  assert.equal(trace.stats.mcp, 1);
  assert.equal(toolEvents(trace)[0].callKey, 'span');
});

test('different simultaneous calls in old and structured transports remain separate', () => {
  const {trace} = analyze([
    record(0, '[MCP -> {http}] | Request | lookup | body={"method":"tools/call","params":{"arguments":{"n":1}}}', {span_id: 'old'}),
    request(1, 'new', 2),
    record(100, '[MCP -> {http}] | Response | lookup | body={"content":[{"type":"text","text":"old"}]}', {span_id: 'old'}),
    response(101, 'new', 'new')]);
  assert.equal(trace.stats.mcp, 2);
});

test('MCP protocol traffic is excluded; failed and incomplete tool calls remain visible', () => {
  const {trace} = analyze([mcp(0, 'Request', 'list', 'tools/list', {method: 'tools/list'}),
    mcp(1, 'Response', 'list', 'tools/list', {tools: []}), request(10, 'failed', 1),
    mcp(20, 'Response', 'failed', 'lookup', {isError: true, content: []}), request(30, 'pending', 2)]);
  const calls = toolEvents(trace);
  assert.equal(trace.stats.mcp, 2);
  assert.ok(calls[0].error);
  assert.equal(calls[0].result, null);
  assert.equal(JSON.parse(calls[1].params).n, 2);
  assert.equal(calls[1].ms, undefined);
  assert.equal(calls[1].result, undefined);
});

test('MCP diagnostics supply wire sizes and name matching without counting handshakes', () => {
  const diagnostic = (ms, span, bytes, body) => record(ms, '[MCP] ProtocolDiagnostic', {
    span_id: span, 'response_headers.content-length': String(bytes), body_prefix: JSON.stringify(body)});
  const {trace} = analyze([request(0, 'first', 1), request(10, 'second', 2),
    diagnostic(19, 'list', 900, {result: {tools: []}}),
    diagnostic(20, 'second', 200, {result: {content: [{type: 'text', text: 'second'}]}}),
    response(30, 'second', 'second'),
    diagnostic(40, 'first', 100, {result: {content: [{type: 'text', text: 'first'}]}}),
    response(50, 'first', 'first')]);
  assert.equal(trace.stats.sizes.mcp.n, 2);
  assert.equal(trace.stats.sizes.mcp.bytes, 300);
  assert.equal(trace.stats.sizes.mcp.max.tool, 'lookup');
  assert.equal(trace.budget.calls.find(c => c.ts === epoch + 30).bytes, 200);
  assert.equal(trace.budget.calls.find(c => c.ts === epoch + 50).bytes, 100);
});

test('Kafka answer includes widgets and status, without claiming delivery to the client', () => {
  const logs = [alfi(0, 'status', [{type: 'intermediate', body: {text: 'Working'}}]),
    alfi(100, 'answer', [textNode('Final answer'), {type: 'dialogSuggestion', body: {text: 'Next'}}]),
    alfi(101, 'answer', [textNode('Final answer'), {type: 'dialogSuggestion', body: {text: 'Next'}}])];
  const {trace, api} = analyze(logs);
  assert.equal(trace.finalAnswer, 'Final answer\n\nКнопки: Next');
  assert.equal(trace.answerParts.length, 2);
  assert.equal(trace.events.filter(e => e.kind === 'answer').length, 1);
  assert.equal(trace.events.filter(e => e.kind === 'status').length, 1);
  assert.equal(trace.meta.ctx.firstName, 'Test');
  assert.equal(trace.delivered, false);
  assert.ok(trace.findings.some(f => f.text.includes('Ответ опубликован в Kafka')));
  const contracts = api.extractContracts(trace.records);
  assert.equal(contracts.filter(c => c.method === 'Kafka').length, 2);
});

test('intermediate and failed Kafka publications do not create final answers', () => {
  const {trace} = analyze([alfi(0, 'status', [{type: 'intermediate', body: {text: 'Working'}}]),
    alfi(100, 'failed', [textNode('Unsent')], {'extra.delivery_status': 'failed'})]);
  assert.equal(trace.finalAnswer, null);
  assert.equal(trace.delivered, false);
});

test('structured RAG counts chunks once alongside the legacy response and exports as RAG', () => {
  const {trace, api} = analyze([record(0, '[ARAG Gateway] Request', {span_id: 'rag', path: '/chunks',
    body: JSON.stringify({system_id: 'test', query: 'Question', filters: {}})}),
    record(50, '[ARAG Gateway] Response', {span_id: 'rag', status_code: 200,
      response_body: '{"items_count":5}', operation_duration_ms: 50}),
    record(51, '[RAG Multidomains] Получено 5 чанков от ARAG')]);
  assert.equal(trace.stats.rag, 5);
  assert.equal(trace.events.find(e => e.kind === 'rag').quote, 'Question');
  const c = api.extractContracts(trace.records)[0];
  assert.equal(c.kind, 'rag');
  assert.equal(c.to, 'arag-gateway');
  assert.equal(c.status, 200);
});

test('structured access rejection is visible even at INFO level; queued response is not an answer', () => {
  const {trace} = analyze([record(0, '[ACCESS] Response', {method: 'POST', path: '/api/v1/run/flow',
    status_code: 403, response_body: '{"detail":"Denied"}'})]);
  assert.equal(trace.events.find(e => e.kind === 'reject').code, 403);
  assert.equal(trace.finalAnswer, null);
  const queued = analyze([record(0, '[ACCESS] Response', {status_code: 200,
    response_body: '{"job_id":"job","status":"queued"}'})]).trace;
  assert.equal(queued.finalAnswer, null);
  assert.equal(queued.delivered, false);
});

test('offered tools are recovered from a structured model request', () => {
  const {trace} = analyze([record(0, '[AlfaGen API] Request', {message_id: 'turn',
    body: JSON.stringify({tools: [{type: 'function', function: {name: 'unused', parameters: {}}}]})}),
    model(100, 'turn', {role: 'assistant', content: 'Done'})]);
  assert.equal(trace.mainAgent.known, true);
  assert.equal(trace.mainAgent.toolset[0].name, 'unused');
  assert.equal(trace.mainAgent.toolset[0].count, 0);
});

test('legacy ASK LLM and MCP transport keep their behavior', () => {
  const {trace} = analyze([record(0, '[ASK LLM] Request | model=old | body: {}'),
    record(50, "[ASK LLM] Response | model=old | body: {'generations': [{'content': 'Legacy'}], 'prompt_tokens': 10, 'completion_tokens': 2, 'total_tokens': 12}"),
    record(60, '[MCP -> {http}] | Request | lookup | body={"method":"tools/call","params":{"arguments":{"n":1}}}'),
    record(80, '[MCP -> {http}] | Response | lookup | body={"content":[{"type":"text","text":"Legacy result"}]}')]);
  assert.equal(trace.stats.llm, 1);
  assert.equal(trace.stats.tokens, 12);
  assert.equal(trace.stats.mcp, 1);
  assert.equal(JSON.parse(toolEvents(trace)[0].params).n, 1);
});

const flowApp = {app_id: 'alfagen-flow'};
function flow(ms, message, fields){
  return record(ms, message, Object.assign({}, flowApp, fields));
}

test('flow model summary and body produce one turn and retain source records', () => {
  const {trace, api} = analyze([
    flow(0, '[AlfaGen API] Request', {span_id: 'llm', message_id: 'turn', body: '{"tools":["lookup"]}'}),
    flow(1, '[AlfaGen API] Request body', {span_id: 'llm', body: '{"messages":[{"role":"user","content":"Test"}]}'}),
    flow(48, '[AlfaGen API] Response body', {span_id: 'llm', response_body: '{"content":"Complete output"}'}),
    model(50, 'turn', {content_preview: 'Complete', content_chars: 15}, {...flowApp, span_id: 'llm', status_code: 200})
  ]);
  const turn = trace.events.find(e => e.kind === 'llm');
  assert.equal(trace.records.length, 4);
  assert.ok(trace.records.some(r => r.msg === '[AlfaGen API] Response body'));
  assert.equal(trace.stats.llm, 1);
  assert.equal(trace.stats.tokens, 120);
  assert.equal(turn.ms, 50);
  assert.equal(turn.content, 'Complete output');
  assert.equal(trace.mainAgent.toolset[0].name, 'lookup');
  const contracts = api.extractContracts(trace.records);
  assert.equal(contracts.length, 1);
  assert.equal(contracts[0].from, 'alfagen-flow');
  assert.equal(contracts[0].ms, 50);
  assert.equal(JSON.parse(contracts[0].req.body).messages[0].content, 'Test');
  assert.equal(JSON.parse(contracts[0].resp.body).content, 'Complete output');
});

test('split MCP records preserve each call and its size when responses arrive in reverse order', () => {
  const rows = [];
  for(const [span, start, end, n, bytes] of [['slow', 0, 100, 1, 100], ['fast', 10, 40, 2, 200]]){
    const common = {span_id: span, operation: 'lookup'};
    rows.push(
      flow(start, '[MCP] Request', {...common, body: '{"method":"tools/call","tool":"lookup","arguments_preview":"{}"}'}),
      flow(start + 1, '[MCP] Request body', {...common, body: JSON.stringify({method: 'tools/call', params: {name: 'lookup', arguments: {n}}})}),
      flow(end - 2, '[MCP] ProtocolDiagnostic', {span_id: span, 'response_headers.content-length': bytes,
        body_prefix: '{"result":{"content":[{"type":"text","text":"data"}]}}'}),
      flow(end - 1, '[MCP] Response body', {...common, response_body: JSON.stringify({content: [{type: 'text', text: String(n)}]})}),
      flow(end, '[MCP] Response', {...common, response_body: '{"isError":false,"content_preview":"data"}',
        status_code: 200, operation_duration_ms: end - start}));
  }
  const {trace, api} = analyze(rows);
  const calls = toolEvents(trace);
  assert.equal(trace.stats.mcp, 2);
  assert.equal(trace.stats.sizes.mcp.bytes, 300);
  assert.equal(trace.budget.calls.find(c => c.ts === epoch + 40).bytes, 200);
  for(const c of calls) assert.equal(JSON.parse(c.params).n, Number(JSON.parse(c.result).content[0].text));
  const contracts = api.extractContracts(trace.records);
  assert.equal(contracts.length, 2);
  assert.equal(contracts[0].ms, 100);
  assert.equal(JSON.parse(contracts[0].req.body).params.arguments.n, 1);
  assert.equal(JSON.parse(contracts[0].resp.body).content[0].text, '1');
});

test('flow summaries remain usable without body records', () => {
  const {trace} = analyze([
    model(50, 'turn', {content_preview: 'Reason', content_chars: 200, tool_calls: [{name: 'lookup', arguments_chars: 12}]}, flowApp),
    flow(60, '[MCP] Request', {span_id: 'mcp', operation: 'lookup',
      body: JSON.stringify({method: 'tools/call', tool: 'lookup', arguments_preview: '{"n":7}'})}),
    flow(80, '[MCP] Response', {span_id: 'mcp', operation: 'lookup', response_body: '{"content_preview":"Short output"}'})
  ]);
  const turn = trace.events.find(e => e.kind === 'llm');
  assert.equal(turn.preview, true);
  assert.equal(turn.calls[0].name, 'lookup');
  assert.equal(turn.calls[0].args, null);
  assert.equal(trace.stats.tokens, 120);
  const call = toolEvents(trace)[0];
  assert.equal(call.params, '{"n":7}');
  assert.equal(JSON.parse(call.result).content_preview, 'Short output');
  assert.match(call.meta, /краткой записи/);
});

test('standalone integration body is usable when the summary was outside the export', () => {
  const {trace, api} = analyze([flow(100, '[ARAG Gateway] Response body',
    {spanId: 'rag', response_body: '[{"text":"First"},{"text":"Second"}]'})]);
  assert.equal(trace.stats.rag, 2);
  const c = api.extractContracts(trace.records)[0];
  assert.equal(c.kind, 'rag');
  assert.equal(JSON.parse(c.resp.body).length, 2);
});

test('alfagen-flow records surface the input and Kafka answer under the logged service name', () => {
  const {trace, api} = analyze([flow(0, '[ACCESS] Request', {path: '/api/v1/alfi/run/flow', span_id: 'run',
    body: '{"input_value":"Original question","session_id":"session"}'}),
    alfi(100, 'answer', [textNode('Final answer')], flowApp)]);
  assert.equal(trace.userQ.text, 'Original question');
  assert.equal(trace.finalAnswer, 'Final answer');
  assert.equal(trace.delivered, false);
  assert.equal(trace.events.find(e => e.kind === 'answer').app, 'alfagen-flow');
  const contracts = api.extractContracts(trace.records);
  assert.equal(contracts.find(c => c.title === 'запуск флоу').to, 'alfagen-flow');
  assert.equal(contracts.find(c => c.method === 'Kafka').from, 'alfagen-flow');
});

test('cancelled flow shows its outcome and an empty model mirror adds no extra turn', () => {
  const {trace} = analyze([alfi(0, 'status', [{type: 'intermediate', body: {text: 'Working'}}], flowApp),
    flow(100, '[ALFI] Job finished | job_id=job | flow_id=flow | status=cancelled | duration_ms=100'),
    record(120, '[messageId=turn] Rest response from LLM: ' + JSON.stringify({
      choices: [{message: {content: 'Provider completed'}, finish_reason: 'stop'}], usage: {total_tokens: 120}
    }), {app_id: 'alfagen-llm-integration-service'}),
    record(121, 'Answer is ready with messageId=turn: payload {}', {app_id: 'alfagen-java-functions-service'})]);
  const cancel = trace.events.find(e => e.kind === 'cancel');
  assert.equal(cancel.app, 'alfagen-flow');
  assert.equal(cancel.ms, 100);
  assert.ok(trace.findings.some(f => f.text === 'Выполнение флоу отменено.'));
  assert.equal(trace.finalAnswer, null);
  assert.equal(trace.stats.llm, 1);
  assert.equal(trace.stats.tokens, 120);
});

const judgeTrace = 'b'.repeat(32);
const evaluatedTrace = 'a'.repeat(32);
function judgeRecord(ms, message, fields = {}){
  return record(ms, message, {traceId: undefined, trace_id: judgeTrace,
    app_id: 'aiagentscn-quality-arbiter', 'attributes.arbiter_item_id': 27,
    'attributes.langfuse_trace_id': evaluatedTrace, 'attributes.record_type': 'agent_step', ...fields});
}
function judgeEntry(ms){
  return record(ms, 'Запрос chat/completions от aiagentscn-quality-arbiter', {
    traceId: undefined, trace_id: judgeTrace, app_id: 'aiagentscn-susuwatari-pod'});
}

test('quality execution keeps judge model turns separate from the evaluated dialogue', () => {
  const quote = JSON.stringify({type: 'assembly', children: [textNode('Quoted for grading')]});
  const {built} = analyze([
    flow(0, '[ACCESS] Request', {path: '/api/v1/alfi/run/flow', body: '{"input_value":"Question"}'}),
    alfi(30, 'answer', [textNode('Real answer')], flowApp),
    judgeEntry(100),
    record(120, '[messageId=turn] Rest response from LLM: ' + JSON.stringify({
      choices: [{message: {content: quote}, finish_reason: 'stop'}], usage: {total_tokens: 12}
    }), {traceId: judgeTrace, app_id: 'alfagen-llm-integration-service'}),
    judgeRecord(150, 'Рассчитана рубрика навыка', {'attributes.metric_name': 'agent.relevance', 'attributes.score': 1})
  ]);
  assert.equal(built.traces.length, 2);
  const run = built.traces.find(t => t.traceId === judgeTrace);
  const dialogue = built.traces.find(t => t.traceId === evaluatedTrace);
  assert.equal(run.qualityRun, true);
  assert.deepEqual(Array.from(run.quality.evaluatedTraceIds), [evaluatedTrace]);
  assert.equal(run.stats.llm, 1);
  assert.equal(run.userQ, null);
  assert.equal(run.finalAnswer, null);
  assert.equal(dialogue.userQ.text, 'Question');
  assert.equal(dialogue.finalAnswer, 'Real answer');
  assert.equal(dialogue.stats.llm, 0);
});

test('quality assessment retains every rubric and the final aggregate for its own item', () => {
  const {trace} = analyze([
    judgeEntry(0),
    judgeRecord(20, 'Начат расчёт рубрики навыка', {'attributes.metric_name': 'agent.relevance'}),
    judgeRecord(30, 'Рассчитана рубрика навыка', {'attributes.metric_name': 'agent.relevance',
      'attributes.score': 1, 'attributes.raw_score': 5, 'attributes.duration_seconds': 0.3}),
    judgeRecord(40, 'Рассчитана рубрика навыка', {'attributes.metric_name': 'agent.completeness',
      'attributes.score': 0, 'attributes.raw_score': 0, 'attributes.duration_seconds': 0.4}),
    judgeRecord(50, 'Рассчитан ToV ответа', {'attributes.aggregate_score': 0.9}),
    judgeRecord(60, 'Завершена оценка ответа навыка', {'attributes.aggregate_score': 0.5,
      'attributes.processing_status': 'completed', 'attributes.metrics_count': 2,
      'attributes.successful_metrics': 2, 'attributes.errors_count': 0}),
    judgeRecord(70, 'Рассчитана рубрика навыка', {'attributes.arbiter_item_id': 28,
      'attributes.langfuse_trace_id': 'c'.repeat(32), 'attributes.metric_name': 'agent.relevance',
      'attributes.score': 0.25})
  ]);
  assert.equal(trace.quality.results.length, 2);
  const completed = trace.quality.results.find(result => result.status === 'completed');
  assert.equal(completed.aggregateScore, '0.5');
  assert.equal(completed.metrics.length, 2);
  const relevance = completed.metrics.find(metric => metric.name === 'agent.relevance');
  assert.equal(relevance.score, '1');
  assert.equal(relevance.rawScore, '5');
  assert.equal(String(relevance.seconds), '0.3');
  assert.equal(completed.metrics.find(metric => metric.name === 'agent.completeness').score, '0');
  const pending = trace.quality.results.find(result => result !== completed);
  assert.equal(pending.aggregateScore ?? null, null);
  assert.equal(pending.metrics[0].score, '0.25');
});

test('evaluation logs without a judge execution marker remain attached to their evaluated trace', () => {
  const {built, trace} = analyze([judgeRecord(0, 'Рассчитана рубрика навыка', {
    'attributes.metric_name': 'agent.relevance', 'attributes.score': 1
  })]);
  assert.equal(built.traces.length, 1);
  assert.equal(trace.traceId, evaluatedTrace);
  assert.equal(Boolean(trace.qualityRun), false);
  assert.equal(trace.quality.results[0].metrics[0].score, '1');
});

test('quality run recovers complete dialogue from judge prompts without treating examples as messages', () => {
  const history = ['### Задание для оценки:', 'Review the dialogue.', '',
    '### Предыдущая история:', 'user: Where is the stock traded?', '',
    'assistant: It is traded on a local exchange.', '', '### Details', 'More information.'];
  const complete = [...history, '', '### Текущий запрос:', 'What about fees?', '',
    '### Ответ для оценки:', 'They depend on the broker.', '',
    '### Критерий оценки:', 'Answer the question.', '',
    '### Калибровочные примеры:', 'user: Example question', 'assistant: Example answer'].join('\n');
  const truncated = [...history, '', 'user: Incomplete question', '', 'assistant: Cut off answer'].join('\n');
  const prompt = (ms, body, cut = false) => {
    const quoted = JSON.stringify(body);
    return record(ms, 'Sending chat request model: "judge"\nmessages {\n  role {\n    value: "user"\n  }\n  content {\n    value: ' +
      (cut ? quoted.slice(0, -1) : quoted + '\n  }\n}'), {
        app_id: 'alfagen-transformation-service', traceId: judgeTrace
      });
  };
  const {trace} = analyze([judgeEntry(0), prompt(10, truncated, true), prompt(20, complete), prompt(30, complete),
    judgeRecord(40, 'Рассчитана рубрика навыка', {'attributes.metric_name': 'agent.relevance', 'attributes.score': 1})]);
  assert.equal(trace.quality.dialogue.history.length, 1);
  const [previous] = trace.quality.dialogue.history;
  assert.equal(previous.question, 'Where is the stock traded?');
  assert.equal(previous.answer, 'It is traded on a local exchange.\n\n### Details\nMore information.');
  assert.equal(trace.quality.dialogue.current.length, 1);
  assert.equal(trace.quality.dialogue.current[0].question, 'What about fees?');
  assert.equal(trace.quality.dialogue.current[0].answer, 'They depend on the broker.');
  assert.equal(trace.userQ, null);
  assert.equal(trace.finalAnswer, null);
});

test('Susuwatari pairs interleaved requests by request_id and emits one contract per hop', () => {
  const proxy = (ms, requestId, msg) => record(ms, msg, {
    app_id: 'aiagentscn-susuwatari-pod', request_id: requestId
  });
  const entry = 'Входящий запрос chat-completions: agent_id=aiagentscn-quality-arbiter, model=judge, stream=False, сообщений=1, символов=50';
  const upstream = 'https://example.test/internal/llm/v1/chat/completions?internal=synthetic';
  const {trace, api} = analyze([
    proxy(0, 'slow', entry),
    proxy(10, 'fast', entry),
    proxy(20, 'slow', `Запрос к upstream LLM: POST ${upstream} размер тела=100 байт, заголовков=2`),
    proxy(30, 'fast', `Запрос к upstream LLM: POST ${upstream} размер тела=200 байт, заголовков=2`),
    proxy(80, 'fast', `Ответ upstream LLM: POST ${upstream} статус=200, размер тела=400 байт, длительность=0.050с`),
    proxy(85, 'fast', 'LLM ответ получен (non-stream): agent_id=aiagentscn-quality-arbiter, model=judge, статус=200, длительность=0.075с, размер ответа=400 байт'),
    proxy(86, 'fast', 'LLM-ответ распарсен (non-stream): agent_id=aiagentscn-quality-arbiter, model=judge, символов в ответе=17, prompt_tokens=12, completion_tokens=3'),
    proxy(120, 'slow', `Ответ upstream LLM: POST ${upstream} статус=503, размер тела=30 байт, длительность=0.100с`),
    proxy(125, 'slow', 'LLM ответ получен (non-stream): agent_id=aiagentscn-quality-arbiter, model=judge, статус=503, длительность=0.125с, размер ответа=30 байт')
  ]);
  const contracts = api.extractContracts(trace.records).filter(c => c.kind === 'llmgw');
  assert.equal(contracts.length, 4);
  const inbound = contracts.filter(c => c.to === 'aiagentscn-susuwatari-pod');
  const outbound = contracts.filter(c => c.from === 'aiagentscn-susuwatari-pod');
  assert.equal(inbound[0].from, 'aiagentscn-quality-arbiter');
  assert.equal(inbound[0].status, 503);
  assert.equal(inbound[1].status, 200);
  assert.equal(inbound[1].ms, 75);
  assert.equal(outbound[0].status, 503);
  assert.equal(outbound[1].status, 200);
  assert.equal(outbound[1].ms, 50);
  assert.equal(outbound[1].endpoint, '/internal/llm/v1/chat/completions');
  assert.ok(contracts.every(c => c.req?.body == null && c.resp?.body == null));
});

test('memory publication is linked to its write by turn identifier', () => {
  const publish = (ms, turn) => record(ms, 'Turn опубликован: ns=default session=session turn=' + turn + ' events=1', {
    app_id: 'aiagentscn-memory-aggregator'
  });
  const write = (ms, turn) => record(ms, 'История: turn=' + turn + ' session=session записан', {
    app_id: 'aiagentscn-chat-memory'
  });
  const {trace, api} = analyze([publish(10, 'one'), publish(20, 'two'), write(30, 'two'), write(50, 'one')]);
  const contracts = api.extractContracts(trace.records).filter(c => c.from === 'aiagentscn-memory-aggregator');
  assert.equal(contracts.length, 2);
  assert.equal(contracts[0].to, 'aiagentscn-chat-memory');
  assert.equal(contracts[0].status, 'записано');
  assert.equal(contracts[0].ms, 40);
  assert.equal(contracts[1].ms, 10);
});
