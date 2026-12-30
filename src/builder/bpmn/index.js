import fs from 'node:fs';
import path from 'node:path';
import BpmnModdle from 'bpmn-moddle';
import dagre from 'dagre';
import yaml from 'yaml';
import atomJson from './atom.json' with { type: 'json' };
import flownetJson from './flownet.json' with { type: 'json' };
import { bpmnLogger, isLogEnabled } from '../common/logger.js';

const FLOW_CHILD_KEYS = new Set(['steps', 'modules']);
const STEP_CHILD_KEYS_BY_TYPE = {
  steps: new Set(['steps', 'modules']),
  tryexcept: new Set(['try', 'except', 'modules']),
  switch: new Set(['switch', 'modules']),
  parallel: new Set(['parallel', 'modules']),
  modules: new Set(['modules']),
};

export function stripFlowDefinition(flow) {
  const def = flow?.definition;
  if (!def || typeof def !== 'object' || Array.isArray(def)) return {};
  const out = {};
  for (const key of Object.keys(def)) {
    if (FLOW_CHILD_KEYS.has(key)) continue;
    out[key] = def[key];
  }
  return out;
}

export function stripStepDefinition(node) {
  const def = node?.definition;
  if (!def || typeof def !== 'object' || Array.isArray(def)) return {};

  // schedule wraps its remaining keys into a child node (like retry), keeping only schedule (+ dynamic).
  if (node.type === 'schedule') {
    const out = {};
    for (const key of Object.keys(def)) {
      if (key === 'schedule' || key === 'dynamic') out[key] = def[key];
    }
    return out;
  }

  const dropKeys = STEP_CHILD_KEYS_BY_TYPE[node.type];
  const out = {};
  for (const key of Object.keys(def)) {
    if (dropKeys && dropKeys.has(key)) continue;
    if (key === 'modules' && node.hasModules) continue;
    if (node.type === 'for' && key === 'for' && def.for && typeof def.for === 'object' && !Array.isArray(def.for)) {
      const forCopy = {};
      for (const fk of Object.keys(def.for)) {
        if (fk === 'steps') continue;
        forCopy[fk] = def.for[fk];
      }
      out[key] = forCopy;
    } else {
      out[key] = def[key];
    }
  }
  return out;
}

function serializePayloadYaml(obj) {
  if (!obj || Object.keys(obj).length === 0) return undefined;
  const text = yaml.stringify(obj, { lineWidth: 0 }).trimEnd();
  return text === '{}' ? undefined : text;
}

function appendExtensionElement(element, moddle, extChild) {
  let ext = element.extensionElements;
  if (!ext) {
    ext = moddle.create('bpmn:ExtensionElements', { values: [] });
    element.extensionElements = ext;
  }
  ext.get('values').push(extChild);
}

function attachFlowExtension(processElement, flow, moddle) {
  const stripped = stripFlowDefinition(flow);
  const body = serializePayloadYaml(stripped);
  if (!body) return;
  const flowExt = moddle.create('flownet:Flow', { body });
  appendExtensionElement(processElement, moddle, flowExt);
}

function attachStepExtension(flowElement, child, moddle) {
  if (child.virtual) return;
  const stripped = stripStepDefinition(child);
  const body = serializePayloadYaml(stripped);
  const attrs = { key: child.name };
  if (typeof child.context?._rewroteOnError === 'string') {
    attrs.sugar = child.context._rewroteOnError;
  } else if (child.context?._rewroteOnError) {
    attrs.sugar = 'onerror';
  }
  if (body !== undefined) attrs.body = body;
  const stepExt = moddle.create('flownet:Step', attrs);
  appendExtensionElement(flowElement, moddle, stepExt);
}

function initNodes(context) {
  const { nodes, nodeIndex, root } = context;

  // First pass: collect inline end events (only once for all nodes)
  const inlineEndEvents = [];
  const processedNodes = new Set();

  const collectInlineEndEvents = (tempNode) => {
    // Skip if already processed
    if (processedNodes.has(tempNode.indexKey)) return;
    processedNodes.add(tempNode.indexKey);

    // Check for inline return (hasReturn flag on non-return nodes)
    if (tempNode.hasReturn && tempNode.type !== 'return') {
      const inlineEndEventKey = `${tempNode.indexKey}/_inline_end`;

      // Check if inline end event already exists (from previous initNodes call)
      if (nodeIndex[inlineEndEventKey]) {
        // Already created, skip
        return;
      }

      // Create inline end event (virtual node)
      const inlineEndEvent = {
        name: '',  // Nameless inline end event
        type: 'return',
        virtual: true,
        parent: tempNode.parent,
        childs: [],
        definition: { return: tempNode.definition.return },
        index: tempNode.parent.childs.length,
        indexKey: inlineEndEventKey,
        pathKey: `${tempNode.pathKey}._inline_end`,
        codeKey: `${tempNode.codeKey}_inline_end`,
        context: { next: null },  // No next for end events
        hasReturn: true,
        _inlineParent: tempNode  // Store reference to parent node
      };

      inlineEndEvents.push(inlineEndEvent);

      if (isLogEnabled('bpmn')) bpmnLogger.info(`[INLINE-RETURN] EndEvent: ${inlineEndEvent.indexKey} (parent: ${tempNode.indexKey})`);
    }

    tempNode.childs.forEach(child => collectInlineEndEvents(child));
  };

  // Collect from all nodes (only once)
  nodes.forEach(node => collectInlineEndEvents(node));

  // Add inline end events to nodes array and nodeIndex
  inlineEndEvents.forEach(inlineEndEvent => {
    inlineEndEvent.parent.childs.push(inlineEndEvent);
    nodeIndex[inlineEndEvent.indexKey] = inlineEndEvent;
    nodes.push(inlineEndEvent);
  });

  // Second pass: create edges
  nodes.forEach(node => {

    const all = [];
    const start = [];

    const iterate = (tempNode) => {

      // Check if this node has an inline end event
      const hasInlineEndEvent = inlineEndEvents.find(e => e._inlineParent === tempNode);

      if (hasInlineEndEvent) {
        // Create edge from tempNode to inline end event
        all.push({
          from: tempNode,
          to: hasInlineEndEvent,
          type: "bpmn:SequenceFlow",
        });

        // Don't process next for nodes with inline return
        // (they terminate at the inline end event)
      }
      else if (tempNode.context.next) {
        all.push({
          from: tempNode,
          to: tempNode.context.next,
          type: "bpmn:SequenceFlow",
        });

        // TODO: TEMP
        if (tempNode === node) {
          start.push({
            to: tempNode.context.next,
            type: "bpmn:SequenceFlow",
            next: true
          });
        }
      }
      tempNode.childs.forEach(tempNodeChild => {

        // TODO: TEMP
        if (tempNode === node) {
          if (node.type === 'switch') {
            // Don't create edge to inline end events from switch
            // (inline end events only accept edges from their parent)
            const isInlineEndEvent = tempNodeChild.indexKey && tempNodeChild.indexKey.endsWith('/_inline_end');
            if (!isInlineEndEvent) {
              start.push({
                to: tempNodeChild,
                type: "bpmn:SequenceFlow",
              });
            }
          }
        }

        iterate(tempNodeChild);
      });
    };

    iterate(node);

    const edges = all
      .filter(w => w.to.parent.indexKey === node.parent.indexKey)
      .map(item => { return { ...item, from: node.indexKey, to: item.to.indexKey } });

    const outside = all
      .filter(w => (w.to.parent.indexKey !== node.parent.indexKey) && !w.to.indexKey.startsWith(node.indexKey + '/'))
      .map(item => { return { ...item, from: node.indexKey, to: item.to.indexKey } });

    // TODO: TEMP
    const starts = start
      .map(item => { return { ...item, to: item.to.indexKey } });

    node.bpmn = node.bpmn || {};
    node.bpmn.edges = removeDuplicates(edges, "to");
    node.bpmn.outside = removeDuplicates(outside, "to");
    node.bpmn.starts = removeDuplicates(starts, "to");
    node.bpmn.type = getBpmnType(node);
    node.bpmn.width = 120;
    node.bpmn.height = 80;

    // Special styling for different node types
    if (node.type === 'return') {
      node.bpmn.width = 36;
      node.bpmn.height = 36;
    }

    // CallActivity (subworkflow chip) - Special color!
    if (node.bpmn.type === 'bpmn:CallActivity') {
      node.bpmn.fill = "#E1F5FE";    // Light blue background
      node.bpmn.stroke = "#0277BD";  // Dark blue border
    }
  });
}

function getBpmnType(node) {
  let bpmnType;

  if (node.type === 'call') {
    // Check if calling a subworkflow (internal), an api:<flow> boundary, or an external function
    const isSubworkflow = Boolean(node.context?.isApiCall) ||
                          node.context?.lib?.type === 'subworkflow' ||
                          node.context?.lib?.type === 'workflow';

    if (isSubworkflow) {
      bpmnType = "bpmn:CallActivity";  // ← Subworkflow / api:<flow> = CallActivity (chip!)
      if (isLogEnabled('bpmn')) bpmnLogger.info(`[CALL] CallActivity (subworkflow): ${node.indexKey} (${node.context?.apiFlow || node.context?.lib?.name || 'unknown'})`);
    } else {
      bpmnType = "bpmn:ServiceTask";  // ← External function = ServiceTask
      if (isLogEnabled('bpmn')) bpmnLogger.info(`[CALL] ServiceTask (external): ${node.indexKey} (${node.context?.lib?.name || 'unknown'})`);
    }
  }
  else if (node.type === 'receive' && node.definition?.receive?.ask !== undefined) {
    // A step that waits for a person to answer (receive: with ask:): BPMN's User Task
    bpmnType = "bpmn:UserTask";
    if (isLogEnabled('bpmn')) bpmnLogger.info(`[RECEIVE] UserTask (ask): ${node.indexKey}`);
  }
  else if (node.type === 'receive') {
    // A step that waits for a message in a run an Atom keeps: BPMN's Receive Task
    bpmnType = "bpmn:ReceiveTask";
    if (isLogEnabled('bpmn')) bpmnLogger.info(`[RECEIVE] ReceiveTask: ${node.indexKey}`);
  }
  else if (node.type === 'form') {
    bpmnType = "bpmn:UserTask";
    if (isLogEnabled('bpmn')) bpmnLogger.info(`[FORM] UserTask: ${node.indexKey}`);
  }
  else if (node.type === 'return') {
    bpmnType = "bpmn:EndEvent";
    if (isLogEnabled('bpmn')) bpmnLogger.info(`[RETURN] EndEvent: ${node.indexKey}`);
  }
  else if (node.type === 'raise') {
    // Context-aware mapping: IntermediateThrowEvent inside try, EndEvent outside
    // Check if this node itself is named 'try' (single-step try block) or any ancestor is a 'try' block
    let isInsideTry = false;

    // Check if this node itself is the try block (single-step try block)
    if (node.name === 'try' && node.parent?.type === 'tryexcept') {
      isInsideTry = true;
    } else {
      // Check ancestors
      let current = node.parent;
      while (current) {
        if (current.name === 'try' && current.parent?.type === 'tryexcept') {
          isInsideTry = true;
          break;
        }
        current = current.parent;
      }
    }

    if (isInsideTry) {
      bpmnType = "bpmn:IntermediateThrowEvent";  // ← Inside try block
      if (isLogEnabled('bpmn')) bpmnLogger.info(`[RAISE] IntermediateThrowEvent (inside try): ${node.indexKey}`);
    } else {
      bpmnType = "bpmn:EndEvent";  // ← Outside try block
      if (isLogEnabled('bpmn')) bpmnLogger.info(`[RAISE] EndEvent (error): ${node.indexKey}`);
    }
  }
  else if (node.type === 'pipeline') {
    bpmnType = "bpmn:ServiceTask";
    if (isLogEnabled('bpmn')) bpmnLogger.info(`[PIPELINE] ServiceTask (external binary): ${node.indexKey} (${node.context?.binaryName || 'unknown'})`);
  }
  else if (node.type === 'http') {
    bpmnType = "bpmn:ServiceTask";
    if (isLogEnabled('bpmn')) bpmnLogger.info(`[HTTP] ServiceTask (external API): ${node.indexKey} (${node.context?.http?.method || 'GET'} ${node.context?.http?.url || 'unknown'})`);
  }
  else if (node.type === 'assign' || node.type === 'new') {
    bpmnType = "bpmn:ScriptTask";
    if (isLogEnabled('bpmn')) bpmnLogger.info(`[${node.type.toUpperCase()}] ScriptTask: ${node.indexKey}`);
  }
  else {
    bpmnType = "bpmn:Task";
    if (isLogEnabled('bpmn')) bpmnLogger.info(`[${node.type.toUpperCase()}] Task: ${node.indexKey}`);
  }

  return bpmnType;
}

// The error a raise step names (raise: { name, code }), when the step says it as it is and not
// as an expression: the error of BPMN that its error event refers to (name, errorCode).
function errorOf(node) {
  const raise = node?.definition?.raise;
  if (raise === null || typeof raise !== 'object') return undefined;
  const said = (value) => (typeof value === 'string' && value && !/^[a-z]+::/.test(value)) || typeof value === 'number';
  if (typeof raise.name !== 'string' || !said(raise.name)) return undefined;
  return { name: raise.name, ...(said(raise.code) ? { code: String(raise.code) } : {}) };
}

function removeDuplicates(array, criteria) {
  return array.filter((obj, pos, arr) => {
    return arr.map(mapObj => mapObj[criteria]).indexOf(obj[criteria]) === pos;
  });
}

// A flow that is a tool of the MCP server (tool: on the flow) starts when a client calls the
// tool: its start event is a message start event, named by the tool, and the message is the
// call. Any other start event is plain.
function startOf(node) {
  if ((node.type === 'workflow' || node.type === 'subworkflow') && node.tool) {
    return { name: `tool: ${node.tool.name}`, definitions: [{ type: 'bpmn:MessageEventDefinition', message: node.tool.name }] };
  }
  // A flow that is a skill of the A2A agent (skill: on the flow) starts when another agent sends
  // it a message: a message start event named by the skill.
  if ((node.type === 'workflow' || node.type === 'subworkflow') && node.skill) {
    return { name: `skill: ${node.skill.id}`, definitions: [{ type: 'bpmn:MessageEventDefinition', message: `skill:${node.skill.id}` }] };
  }
  // The front desk of the A2A agent (agent: on the flow) starts when another agent sends a
  // message that names no skill: a message start event named agent: <flow>.
  if ((node.type === 'workflow' || node.type === 'subworkflow') && node.agentDesk) return agentStartOf(node);
  // A flow that is a resource of the MCP server (resource: on the flow) starts when a client
  // reads it: a message start event named by its URI.
  if ((node.type === 'workflow' || node.type === 'subworkflow') && node.resource) return resourceStartOf(node);
  // A flow that is a prompt of the MCP server (prompt-template: on the flow) starts when a client
  // gets the prompt: a message start event named by the prompt.
  if ((node.type === 'workflow' || node.type === 'subworkflow') && node.promptTemplate) return promptStartOf(node);
  return {};
}

function promptStartOf(node) {
  return { name: `prompt-template: ${node.promptTemplate.name}`, definitions: [{ type: 'bpmn:MessageEventDefinition', message: `prompt-template:${node.promptTemplate.name}` }] };
}

function resourceStartOf(node) {
  // When it tells of changes (updates:): read again at a pace, a file it is made of.
  const updates = node.resource.updates;
  const told = updates ? [updates.every ? `every ${updates.every} s` : null, ...(updates.watch || []).map(one => `watch ${one}`)].filter(Boolean).join(', ') : '';
  return { name: `resource: ${node.resource.uri}${told ? ` (updates: ${told})` : ''}`, definitions: [{ type: 'bpmn:MessageEventDefinition', message: `resource:${node.resource.uri}` }] };
}

function agentStartOf(node) {
  return { name: `agent: ${node.name}`, definitions: [{ type: 'bpmn:MessageEventDefinition', message: `agent:${node.name}` }] };
}

// The other ways a flow starts, beside the one startOf draws: a flow that is a tool and a skill
// (or the front desk) starts by the message of each; a tool or skill that a step of another flow calls also by
// that call (a plain start event, the one a call activity needs).
function moreStartsOf(node, nodes) {
  const more = [];
  if (node.tool && node.skill) more.push({ name: `skill: ${node.skill.id}`, definitions: [{ type: 'bpmn:MessageEventDefinition', message: `skill:${node.skill.id}` }] });
  if ((node.tool || node.skill) && node.agentDesk) more.push(agentStartOf(node));
  if ((node.tool || node.skill || node.agentDesk) && node.resource) more.push(resourceStartOf(node));
  if ((node.tool || node.skill || node.agentDesk || node.resource) && node.promptTemplate) more.push(promptStartOf(node));
  if (isCalledFlow(node, nodes)) more.push({});
  return more;
}

// A tool or skill flow that a step of another flow calls (call: <flow>) is started both ways:
// by the message of a client, and by the call activity of that step, which in BPMN needs a
// plain start event. It gets both.
function isCalledFlow(node, nodes) {
  if (!node.tool && !node.skill && !node.agentDesk && !node.resource && !node.promptTemplate) return false;
  return (nodes || []).some(other => other.type === 'call'
    && (other.context?.lib?.type === 'subworkflow' || other.context?.lib?.type === 'workflow')
    && other.context?.lib?.name === node.name);
}

function createVirtualNodes(context) {
  const { nodes, nodeIndex, root } = context;

  const targetNodes = context.targetNodes || root.childs;

  targetNodes.forEach(node => {

    const isProcess = node.type === 'workflow' || node.type === 'subworkflow';

    const isSubProcess = !isProcess
      && node.childs.filter(w => !w.virtual).length > 0
      ;

    // Force try/except blocks to be SubProcess (even if they have no children)
    const isTryExceptBlock = (node.name === 'try' || node.name === 'except')
      && node.parent?.type === 'tryexcept';

    // Force schedule blocks to be SubProcess (container for timer event)
    const isScheduleBlock = node.type === 'schedule';

    // Force retry blocks to be SubProcess (container for retry logic)
    const isRetryBlock = node.type === 'retry';

    if (isSubProcess || isTryExceptBlock || isScheduleBlock || isRetryBlock) {
      const originalBpmnType = node.bpmn.type;
      const originalWidth = node.bpmn.width;
      const originalHeight = node.bpmn.height;
      const originalFill = node.bpmn.fill;
      const originalStroke = node.bpmn.stroke;
      node.bpmn.type = "bpmn:SubProcess";

      // Add loop marker for 'for' step type
      if (node.type === 'for') {
        node.bpmn.loopCharacteristics = true;  // Will be converted to StandardLoopCharacteristics
        if (isLogEnabled('bpmn')) bpmnLogger.info(`[FOR] SubProcess + Loop Marker: ${node.indexKey}`);
      }

      // If try block contains only a raise step (single-step try block),
      // create a virtual IntermediateThrowEvent inside the SubProcess
      if (node.name === 'try' && node.type === 'raise' && node.parent?.type === 'tryexcept') {
        const vNode = createVirtualNode({
          location: 0,
          ...context,
          parent: node,
          bpmnType: "bpmn:IntermediateThrowEvent",
          type: "raise",
          attrs: {},
          definitions: [{ type: "bpmn:ErrorEventDefinition", error: errorOf(node) }]
        });

        if (isLogEnabled('bpmn')) bpmnLogger.info(`[VIRTUAL] IntermediateThrowEvent for single-step try block: ${node.indexKey}`);
      } else if (isTryExceptBlock && !isSubProcess) {
        // Single-step try: or except: block (call, assign, return, pipeline, http, form, receive, raise in except, etc.):
        // keep the outer SubProcess (so BoundaryEvent attaches cleanly) and emit the real step as a virtual
        // inner task/event so its BPMN type, name, calledElement, and flownet:call attributes are preserved (#331).
        const innerName =
          node.definition?.title ||
          node.context?.apiFlow ||
          node.context?.binName ||
          node.context?.lib?.name ||
          node.context?.binaryName ||
          node.type;
        const definitions =
          node.type === 'raise'
            ? [{ type: "bpmn:ErrorEventDefinition", error: errorOf(node) }]
            : undefined;
        const vNode = createVirtualNode({
          location: 0,
          ...context,
          parent: node,
          bpmnType: originalBpmnType,
          type: node.type,
          name: innerName,
          attrs: {},
          definitions,
        });
        vNode.context = node.context;
        vNode.definition = node.definition;
        vNode.label = node.label;
        vNode.bpmn.width = originalWidth;
        vNode.bpmn.height = originalHeight;
        if (originalFill) vNode.bpmn.fill = originalFill;
        else delete vNode.bpmn.fill;
        if (originalStroke) vNode.bpmn.stroke = originalStroke;
        else delete vNode.bpmn.stroke;
        if (node.type === 'return') {
          node.bpmn.width = 120;
          node.bpmn.height = 80;
        }
        if (originalBpmnType === 'bpmn:CallActivity') {
          delete node.bpmn.fill;
          delete node.bpmn.stroke;
        }
        if (isLogEnabled('bpmn')) bpmnLogger.info(`[VIRTUAL] ${originalBpmnType} for single-step ${node.name} block: ${node.indexKey}`);
      }
    }

    if (isProcess || isSubProcess) {

      // Find first node (excluding modules and inline end events)
      const firstNode = node.childs.filter(w =>
        w.module !== true &&
        !w.indexKey.endsWith('/_inline_end')
      )[0];

      // Modules intermediate catch event
      const childModules = node.childs.filter(w => w.module === true);
      childModules.forEach(moduleNode => {
        const vNode = createVirtualNode({ ...context, parent: node, bpmnType: "bpmn:IntermediateCatchEvent", type: "inter", definitions: [{ type: "bpmn:SignalEventDefinition" }] });
        vNode.bpmn.edges = [{ from: vNode.indexKey, to: moduleNode.indexKey, type: "bpmn:SequenceFlow" }];
      });

      // tryNode
      const tryNode = node.childs.find(w => w.name === "try" && w.module !== true && node.type === 'tryexcept');
      const exceptNodes = node.childs.filter(w => w.name === "except" && w.module !== true && node.type === 'tryexcept');
      if (tryNode && exceptNodes.length) {
        // Except nodes
        exceptNodes.forEach(exceptNode => {
          const vNode = createVirtualNode({ location: node.childs.indexOf(exceptNode), ...context, parent: node, bpmnType: "bpmn:BoundaryEvent", type: "boundary", attrs: { attachedToRef: tryNode }, definitions: [{ type: "bpmn:ErrorEventDefinition" }] });
          vNode.bpmn.edges = [{ from: vNode.indexKey, to: exceptNode.indexKey, type: "bpmn:SequenceFlow" }];

          if (isLogEnabled('bpmn')) bpmnLogger.info(`[TRY-EXCEPT] BoundaryEvent: ${node.indexKey} (try: ${tryNode.indexKey}, except: ${exceptNode.indexKey})`);
        });
      }

      // raiseNode
      const raiseNode = node.childs.find(w => w.type === "raise");
      if (raiseNode) {
        const vEndNode = createVirtualNode({ ...context, parent: node, bpmnType: "bpmn:EndEvent", type: "end", name: `ERROR`, definitions: [{ type: "bpmn:ErrorEventDefinition", error: errorOf(raiseNode) }] });
        raiseNode.bpmn.edges = [{ from: raiseNode.indexKey, to: vEndNode.indexKey, type: "bpmn:SequenceFlow" }];
      }

      // scheduleNode - create virtual timer event
      if (node.type === 'schedule') {
        const scheduledChild = node.childs[0]; // Schedule has exactly one child
        if (scheduledChild) {
          // Create virtual StartEvent with TimerEventDefinition
          const vStartNode = createVirtualNode({
            ...context,
            parent: node,
            bpmnType: "bpmn:StartEvent",
            type: "timer-start",
            definitions: [{
              type: "bpmn:TimerEventDefinition",
              timerType: "timeCycle",
              // The cron of the step, when it is written as it is (not an expression).
              expression: typeof node.definition?.schedule?.cron === 'string' && !/^[a-z]+::/.test(node.definition.schedule.cron) ? node.definition.schedule.cron : undefined
            }]
          });

          // Connect timer start to child
          vStartNode.bpmn.edges = [{ from: vStartNode.indexKey, to: scheduledChild.indexKey, type: "bpmn:SequenceFlow" }];

          if (isLogEnabled('bpmn')) bpmnLogger.info(`[SCHEDULE] SubProcess + TimerStartEvent: ${node.indexKey} (cron: ${node.context?.cron})`);
        }
      }

      if (firstNode) {
        // Special handling for schedule step type - skip normal start event (timer start already created)
        if (node.type === 'schedule') {
          // Timer StartEvent already created above, no need for normal StartEvent
          if (isLogEnabled('bpmn')) bpmnLogger.info(`[SCHEDULE] Skipping normal StartEvent (using TimerStartEvent): ${node.indexKey}`);
        }
        // Special handling for retry step type - use normal start with loop characteristics
        else if (node.type === 'retry') {
          // Retry uses normal StartEvent but SubProcess has loop characteristics
          const vStartNode = createVirtualNode({ ...context, parent: node, bpmnType: "bpmn:StartEvent", type: "start" });
          vStartNode.bpmn.edges.push({ from: vStartNode.indexKey, to: firstNode.indexKey, type: "bpmn:SequenceFlow" });

          if (isLogEnabled('bpmn')) bpmnLogger.info(`[RETRY] SubProcess with loop characteristics: ${node.indexKey} (attempts: ${node.context?.attempts})`);
        }
        // Special handling for parallel step type
        else if (node.type === 'parallel') {
          const vStartNode = createVirtualNode({ ...context, parent: node, bpmnType: "bpmn:StartEvent", type: "start" });
          const vForkNode = createVirtualNode({ ...context, parent: node, bpmnType: "bpmn:ParallelGateway", type: "fork" });
          const vJoinNode = createVirtualNode({ ...context, parent: node, bpmnType: "bpmn:ParallelGateway", type: "join" });
          const vEndNode = createVirtualNode({ ...context, parent: node, bpmnType: "bpmn:EndEvent", type: "end" });

          // Start → Fork
          vStartNode.bpmn.edges = [{ from: vStartNode.indexKey, to: vForkNode.indexKey, type: "bpmn:SequenceFlow" }];

          // Fork → All children
          const parallelChildren = node.childs.filter(w => !w.virtual && !w.module && !w.indexKey.endsWith('/_inline_end'));
          vForkNode.bpmn.edges = parallelChildren.map(child => {
            return { from: vForkNode.indexKey, to: child.indexKey, type: "bpmn:SequenceFlow" };
          });

          // All children → Join
          parallelChildren.forEach(child => {
            child.bpmn.edges = [{ from: child.indexKey, to: vJoinNode.indexKey, type: "bpmn:SequenceFlow" }];
          });

          // Join → End
          vJoinNode.bpmn.edges = [{ from: vJoinNode.indexKey, to: vEndNode.indexKey, type: "bpmn:SequenceFlow" }];

          if (isLogEnabled('bpmn')) bpmnLogger.info(`[PARALLEL] Fork/Join Gateways: ${node.indexKey} (${parallelChildren.length} children)`);
        }
        else if (node.bpmn.starts.length > 1) {

          const vStartNode = createVirtualNode({ ...context, parent: node, bpmnType: "bpmn:StartEvent", type: "start", ...startOf(node) });
          const vSwitchNode = createVirtualNode({ ...context, parent: node, bpmnType: "bpmn:ExclusiveGateway", type: "switch" });
          vStartNode.bpmn.edges = [{ from: vStartNode.indexKey, to: vSwitchNode.indexKey, type: "bpmn:SequenceFlow" }];
          for (const start of moreStartsOf(node, nodes)) {
            const vMoreStart = createVirtualNode({ ...context, parent: node, bpmnType: "bpmn:StartEvent", type: "start", ...start });
            vMoreStart.bpmn.edges = [{ from: vMoreStart.indexKey, to: vSwitchNode.indexKey, type: "bpmn:SequenceFlow" }];
          }
          vSwitchNode.bpmn.edges = node.bpmn.starts.map(m => { return { ...m, from: vSwitchNode.indexKey } });

          const nextNode = vSwitchNode.bpmn.edges.find(w => w.next === true);

          if (nextNode) {
            const vEndNode = createVirtualNode({ ...context, parent: node, bpmnType: "bpmn:EndEvent", type: "end", name: nextNode.to });
            nextNode.to = vEndNode.indexKey;
          }
        }
        else {
          const vStartNode = createVirtualNode({ ...context, parent: node, bpmnType: "bpmn:StartEvent", type: "start", ...startOf(node) });
          vStartNode.bpmn.edges.push({ from: vStartNode.indexKey, to: firstNode.indexKey, type: "bpmn:SequenceFlow" });
          for (const start of moreStartsOf(node, nodes)) {
            const vMoreStart = createVirtualNode({ ...context, parent: node, bpmnType: "bpmn:StartEvent", type: "start", ...start });
            vMoreStart.bpmn.edges.push({ from: vMoreStart.indexKey, to: firstNode.indexKey, type: "bpmn:SequenceFlow" });
          }
        }
      }
      else {
        // No firstNode found (only modules or inline end events)
        // Don't create start event - it has nowhere to go!
        if (isLogEnabled('bpmn')) bpmnLogger.info(`[START-EVENT] skipped (no valid firstNode): ${node.indexKey}`);
      }

      const outsideNodes = node.childs.filter(w =>
        w.virtual !== true &&
        w.bpmn.outside.length &&
        w.bpmn.type !== 'bpmn:EndEvent'
      );

      outsideNodes.forEach(noEndNode => {
        noEndNode.bpmn.outside.forEach(out => {
          const location = targetNodes.indexOf(node);
          const vEndNode = createVirtualNode({ ...context, parent: node, bpmnType: "bpmn:EndEvent", type: "end", name: out.to, location: location + 1 });

          noEndNode.bpmn.edges.push({ from: noEndNode.indexKey, to: vEndNode.indexKey, type: "bpmn:SequenceFlow" });
        })
      });

      const switchRequiredNodes = node.childs.filter(w =>
        w.virtual !== true &&
        w.bpmn.edges.length > 1
      );

      // add virtual switch node
      switchRequiredNodes.forEach(switchRequiredNode => {

        const location = targetNodes.indexOf(switchRequiredNode);

        const vSwitchNode = createVirtualNode({ ...context, parent: node, bpmnType: "bpmn:ExclusiveGateway", type: "switch", location: location + 1 });

        vSwitchNode.bpmn.edges = switchRequiredNode.bpmn.edges.map(m => { return { ...m, from: vSwitchNode.indexKey } });

        switchRequiredNode.bpmn.edges = [{ from: switchRequiredNode.indexKey, to: vSwitchNode.indexKey, type: "bpmn:SequenceFlow" }];
        switchRequiredNode.bpmn.outside = [];
      });
    }
    createVirtualNodes({ ...context, targetNodes: node.childs });
  });
}

// THE END OF A PATH: next: end (stop, none) ends the path at the step. Drawn as an end event
// after it, named by what it ends: the innermost of a round of a for loop, a branch of a
// parallel step, or the flow. Ending the flow from inside a group (an if, a steps group, a
// try) is a terminate end event: in BPMN that is how a path inside a sub-process ends more
// than that sub-process. (Up to 1.28.0 nothing was drawn: the path stopped with no element,
// and inside a group the diagram went on to the next step.)
const ENDS = ['end', 'stop', 'none'];
function createPathEnds(context) {
  const { nodes } = context;
  for (const node of nodes.filter(n => !n.virtual && n.parent && n.context?.transform)) {
    const word = node.definition?.next;
    if (!ENDS.includes(word) || node.hasReturn || node.context.next) continue;
    if ((node.bpmn?.edges?.length || 0) + (node.bpmn?.outside?.length || 0) > 0) continue;

    let ends = 'flow';
    let insideGroup = false;
    for (let up = node.parent; up; up = up.parent) {
      if (up.type === 'for') { ends = 'round'; break; }
      if (up.type === 'parallel') { ends = 'branch'; break; }
      if (up.type === 'workflow' || up.type === 'subworkflow') break;
      insideGroup = true;
    }
    const terminate = ends === 'flow' && insideGroup;
    const v = createVirtualNode({
      ...context,
      parent: node.parent,
      bpmnType: 'bpmn:EndEvent',
      type: 'path-end',
      name: `${word}: ${ends}`,
      location: node.parent.childs.indexOf(node) + 1,
      definitions: terminate ? [{ type: 'bpmn:TerminateEventDefinition' }] : undefined
    });
    node.bpmn.edges = [{ from: node.indexKey, to: v.indexKey, type: 'bpmn:SequenceFlow' }];
    if (isLogEnabled('bpmn')) bpmnLogger.info(`[PATH-END] ${node.indexKey}: next: ${word} ends the ${ends}${terminate ? ' (terminate)' : ''}`);
  }
}

// CHANGES: a tool that says changes: tells, when it ends well, that those resources changed
// (fnetai/cli#121). Its ends at the level of the flow (not an error or a terminate end) are message
// end events: changed: <uri>, ..., the message the subscribers of those resources get.
function createChangeEnds(context) {
  const { nodes } = context;
  for (const flow of nodes.filter(node => (node.type === 'workflow' || node.type === 'subworkflow') && node.tool?.changes?.length)) {
    // The URIs, apart by a space (a URI has none; a template may hold a comma).
    const uris = flow.tool.changes.map(change => change.uri).join(' ');
    // The ends of the flow: those at its own level, and a return at any depth (it ends the flow).
    const ends = [];
    const find = (node, top) => {
      for (const child of node.childs || []) {
        if (child.bpmn?.type === 'bpmn:EndEvent' && !child.bpmn.definitions && (top || child.type === 'return' || child.indexKey?.endsWith('/_inline_end'))) ends.push(child);
        find(child, false);
      }
    };
    find(flow, true);
    for (const end of ends) {
      end.bpmn.definitions = [{ type: 'bpmn:MessageEventDefinition', message: `changed:${uris}` }];
      end.label = end.name ? `${end.name} (changed: ${uris})` : `changed: ${uris}`;
    }
  }
}

// SIGNALS: signal: <name> and wait: <name> of a step are BPMN signal events of that name.
// After the step: an intermediate throw event for its signal, then an intermediate catch
// event for its wait (a step signals, then waits). What went out of the step goes out of
// the last of them. A step that has nothing to hand on does not wait, and gets no catch.
function createSignalEvents(context) {
  const { nodes } = context;
  const steps = nodes.filter(node => !node.virtual && node.parent && node.context?.transform);
  for (const node of steps) {
    const { signal, wait } = node.context.transform;
    // As the engine decides: a step waits when it hands something on (a next, a return, the
    // end of a step that contains steps that the way on passes)
    const handsOn = !!(node.context.next || node.context.transform.return || node.endIsPassed);
    const events = [];
    // raise sends no signal: nothing is drawn for one
    if (typeof signal === 'string' && node.type !== 'raise') events.push({ bpmnType: 'bpmn:IntermediateThrowEvent', type: 'signal-throw', name: signal });
    if (typeof wait === 'string' && handsOn) events.push({ bpmnType: 'bpmn:IntermediateCatchEvent', type: 'signal-catch', name: wait });
    if (events.length === 0) continue;

    let from = node;
    const goesOut = { edges: node.bpmn.edges || [], outside: node.bpmn.outside || [] };
    node.bpmn.edges = [];
    node.bpmn.outside = [];
    for (const event of events) {
      const at = node.parent.childs.indexOf(from) + 1;
      const v = createVirtualNode({
        ...context,
        parent: node.parent,
        bpmnType: event.bpmnType,
        type: event.type,
        name: event.name,
        location: at,
        definitions: [{ type: 'bpmn:SignalEventDefinition', signal: event.name }]
      });
      from.bpmn.edges.push({ from: from.indexKey, to: v.indexKey, type: 'bpmn:SequenceFlow' });
      from = v;
    }
    from.bpmn.edges = goesOut.edges.map(edge => ({ ...edge, from: from.indexKey }));
    from.bpmn.outside = goesOut.outside.map(edge => ({ ...edge, from: from.indexKey }));
    if (isLogEnabled('bpmn')) bpmnLogger.info(`[SIGNAL] ${node.indexKey}: ${events.map(e => `${e.type}(${e.name})`).join(' -> ')}`);
  }
}

// RECEIVE: a step with receive: is a Receive Task, named by the message it waits for (the
// names when they are written as they are, the step's name when they are an expression), with
// a message element when it is one name. until: is a timer boundary event on the task (with
// the time when it is written as it is): the wait ends by the message or by the time, and the
// flow goes on at the same step either way, so the task and its timer each have a way out to
// it. Where the step is the last, both go to one end event: the next leg ends there, with no
// value. fnetai/cli#212.
// A receive: with ask: is a User Task (a person does it), named by what the person is asked
// (say:, where it is written as it is; else as the Receive Task is named), with no message
// element; its until: is the same timer. fnetai/cli#218.
function createReceiveEvents(context) {
  const { nodes } = context;
  const written = (value) => typeof value === 'string' && !/^[a-z]+::/.test(value);
  for (const node of nodes.filter(one => !one.virtual && one.type === 'receive' && one.parent)) {
    const receive = node.definition?.receive || {};
    const names = receive.message === undefined ? [] : (Array.isArray(receive.message) ? receive.message : [receive.message]);
    const say = receive.ask !== null && typeof receive.ask === 'object' ? receive.ask.say : undefined;
    if (receive.ask !== undefined && written(say)) node.label = say;
    else if (names.length > 0 && names.every(written)) {
      node.label = names.join(', ');
      if (names.length === 1 && receive.ask === undefined) node.bpmn.message = names[0];
    }
    const next = node.context?.next;
    // The last step: the task (and its timer) go to an end event, where the next leg ends.
    if (!next && (node.bpmn.edges || []).length === 0 && (node.bpmn.outside || []).length === 0) {
      const end = createVirtualNode({ ...context, parent: node.parent, bpmnType: 'bpmn:EndEvent', type: 'end', location: node.parent.childs.indexOf(node) + 1 });
      node.bpmn.edges = [{ from: node.indexKey, to: end.indexKey, type: 'bpmn:SequenceFlow' }];
    }
    if (receive.until === undefined) continue;
    const at = node.parent.childs.indexOf(node) + 1;
    const timer = createVirtualNode({
      ...context,
      parent: node.parent,
      bpmnType: 'bpmn:BoundaryEvent',
      type: 'receive-until',
      name: 'until',
      location: at,
      attrs: { attachedToRef: node },
      definitions: [{ type: 'bpmn:TimerEventDefinition', timerType: 'timeDate', expression: written(receive.until) ? receive.until : undefined }]
    });
    if (next) timer.bpmn.edges = [{ from: timer.indexKey, to: next.indexKey, type: 'bpmn:SequenceFlow' }];
    // The last step (or next: end): where the task goes, the timer goes too.
    else if (node.bpmn.edges?.[0]) timer.bpmn.edges = [{ from: timer.indexKey, to: node.bpmn.edges[0].to, type: 'bpmn:SequenceFlow' }];
    if (isLogEnabled('bpmn')) bpmnLogger.info(`[RECEIVE] ${node.indexKey}: until is a timer boundary event`);
  }
}

function createVirtualNode(context) {
  const { parent, nodes, nodeIndex, bpmnType, type, name, outside, location, definitions, attrs } = context;

  const index = parent.childs.filter(w => w.type === `v${type}`).length;

  if (isLogEnabled('bpmn')) bpmnLogger.info(`[VIRTUAL] ${type.toUpperCase()} → ${bpmnType}: ${parent.indexKey}/_${type}${index}`);

  const virtualNode = {
    indexKey: `${parent.indexKey}/_${type}${index}`,
    pathKey: `${parent.pathKey}._${type}${index}`,
    type: `v${type}`,
    name: name,
    bpmn: {
      edges: [],
      outside: [],
      type: bpmnType,
      width: 36,
      height: 36,
      fill: "#c8e6c9",
      stroke: "#205022",
      definitions,
      attrs
    },
    virtual: true,
    childs: []
  }

  parent.childs.splice(location || 0, 0, virtualNode);
  nodes.push(virtualNode);
  nodeIndex[virtualNode.indexKey] = virtualNode;

  return virtualNode;
}

function create(context) {

  const { targetNode, targetFlowElementsContainer, targetPlaneElement, moddle, elementIndex, nodeIndex, diagrams, nodes } = context;

  createFlowNodes(context);

  createSequenceFlows(context);

  createDiagram(context);

  createSubprocesses(context);
}

function createFlowNodes(context) {
  const { targetNode, targetFlowElementsContainer, targetPlaneElement, moddle, elementIndex, nodeIndex, nodes } = context;
  const flowElements = targetFlowElementsContainer.get('flowElements');
  targetFlowElementsContainer.$nodes = targetFlowElementsContainer.$nodes || [];

  if (isLogEnabled('bpmn')) bpmnLogger.info(`[BPMN] Creating elements for: ${targetNode.indexKey} (${targetNode.childs.length} children)`);

  // create flow nodes
  targetNode.childs.forEach(child => {

    const flowElement = moddle.create(child.bpmn.type, { id: `node.${child.pathKey}`, name: child.definition?.title || child.label || child.name });
    elementIndex[flowElement.id] = flowElement;
    flowElement.$isNode = true;
    flowElement.$node = child;
    child.$flow = flowElement;
    targetFlowElementsContainer.$nodes.push(flowElement);
    flowElements.push(flowElement);

    // The message a Receive Task waits for: one message element for each name
    if (child.bpmn.message) {
      const root = Object.values(elementIndex).find(w => w?.$type === 'bpmn:Definitions');
      const id = `message_${String(child.bpmn.message).replace(/[^A-Za-z0-9.-]/g, ch => `_x${ch.charCodeAt(0).toString(16)}_`)}`;
      let message = elementIndex[id];
      if (!message && root) {
        message = moddle.create('bpmn:Message', { id, name: child.bpmn.message });
        root.get('rootElements').push(message);
        elementIndex[id] = message;
      }
      if (message) flowElement.messageRef = message;
    }

    // Add calledElement for CallActivity (subworkflow chip or api:<flow>!)
    if (child.bpmn.type === 'bpmn:CallActivity' && (child.context?.isApiCall || child.context?.lib)) {
      flowElement.calledElement = child.context?.isApiCall ? child.context.apiFlow : child.context.lib.name;
      if (child.context?.isApiCall) {
        flowElement.set('flownet:call', `api:${child.context.apiFlow}`);
      }
      if (isLogEnabled('bpmn')) bpmnLogger.info(`[CREATED] ${child.bpmn.type} (chip!): ${flowElement.id} → ${flowElement.calledElement}`);
    } else if (child.bpmn.type === 'bpmn:ServiceTask' && child.context?.isBinCall && child.context?.binName) {
      flowElement.set('flownet:call', `bin:${child.context.binName}`);
      if (isLogEnabled('bpmn')) bpmnLogger.info(`[CREATED] ${child.bpmn.type} (bin): ${flowElement.id} → bin:${child.context.binName}`);
    } else if (isLogEnabled('bpmn')) {
      bpmnLogger.info(`[CREATED] ${child.bpmn.type}: ${flowElement.id}${child.virtual ? ' (virtual)' : ''}`);
    }

    if (child.bpmn.attrs) {
      const attrKeys = Object.keys(child.bpmn.attrs);
      attrKeys.forEach(attrKey => {
        if (attrKey === 'attachedToRef')
          flowElement.set(attrKey, child.bpmn.attrs[attrKey].$flow);
      });
    }

    if (child.bpmn.definitions) {
      const definitons = child.bpmn.definitions.map(m => {
        const temp = moddle.create(m.type);
        // A signal of a name is one element of the definitions, found by every event of it
        if (m.signal) {
          const root = Object.values(elementIndex).find(w => w?.$type === 'bpmn:Definitions');
          // One id for each name, and no two names on one id (order:ready, order_ready)
          const id = `signal_${String(m.signal).replace(/[^A-Za-z0-9.-]/g, ch => `_x${ch.charCodeAt(0).toString(16)}_`)}`;
          let signal = elementIndex[id];
          if (!signal && root) {
            signal = moddle.create('bpmn:Signal', { id, name: m.signal });
            root.get('rootElements').push(signal);
            elementIndex[id] = signal;
          }
          if (signal) temp.signalRef = signal;
        }
        // The call of a tool: one message element for each tool, found by its start event
        if (m.message) {
          const root = Object.values(elementIndex).find(w => w?.$type === 'bpmn:Definitions');
          const id = `message_${String(m.message).replace(/[^A-Za-z0-9.-]/g, ch => `_x${ch.charCodeAt(0).toString(16)}_`)}`;
          let message = elementIndex[id];
          if (!message && root) {
            message = moddle.create('bpmn:Message', { id, name: m.message });
            root.get('rootElements').push(message);
            elementIndex[id] = message;
          }
          if (message) temp.messageRef = message;
        }
        // The error a raise names: one error element for each name, found by its error events
        if (m.error) {
          const root = Object.values(elementIndex).find(w => w?.$type === 'bpmn:Definitions');
          const id = `error_${String(m.error.name).replace(/[^A-Za-z0-9.-]/g, ch => `_x${ch.charCodeAt(0).toString(16)}_`)}`;
          let error = elementIndex[id];
          if (!error && root) {
            error = moddle.create('bpmn:Error', { id, name: m.error.name, ...(m.error.code !== undefined ? { errorCode: m.error.code } : {}) });
            root.get('rootElements').push(error);
            elementIndex[id] = error;
          }
          if (error) temp.errorRef = error;
        }
        // The timer of a schedule: when it runs, as the cron the step says
        if (m.timerType && m.expression) temp.set(m.timerType, moddle.create('bpmn:FormalExpression', { body: m.expression }));
        const attrKeys = Object.keys(m.attrs || {});
        attrKeys.forEach(attrKey => {
          temp.set(attrKey, m.attrs[attrKey]);
        });
        return temp;
      });
      flowElement.eventDefinitions = definitons;
    }

    // Add loop characteristics for 'for' step type
    if (child.bpmn.loopCharacteristics && child.bpmn.type === 'bpmn:SubProcess') {
      flowElement.loopCharacteristics = moddle.create('bpmn:StandardLoopCharacteristics');
      if (isLogEnabled('bpmn')) bpmnLogger.info(`[LOOP] Added loop marker to: ${flowElement.id} (${child.type})`);
    }

    // Additive lossless step payload (<flownet:step key="..." [sugar="onerror"]>) for non-virtual steps (#337)
    attachStepExtension(flowElement, child, moddle);
  });
}

function createSequenceFlows(context) {
  const { targetNode, targetFlowElementsContainer, targetPlaneElement, moddle, elementIndex, nodeIndex } = context;
  const flowElements = targetFlowElementsContainer.get('flowElements');
  targetFlowElementsContainer.$edges = targetFlowElementsContainer.$edges || [];

  // create sequence flows
  targetNode.childs.forEach(child => {

    const edges = child.bpmn.edges;

    edges.forEach(edge => {

      const fromNode = child;
      const toNode = nodeIndex[edge.to];
      const id = `edge.${fromNode.pathKey}_${toNode.pathKey}`;
      if (elementIndex[id]) return;

      const sourceRef = elementIndex[`node.${fromNode.pathKey}`];
      const targetRef = elementIndex[`node.${toNode.pathKey}`];

      const flowElement = moddle.create(edge.type, { id, sourceRef, targetRef });
      elementIndex[flowElement.id] = flowElement;
      flowElement.$is_edge = true;

      sourceRef.get('outgoing').push(flowElement);
      targetRef.get('incoming').push(flowElement);

      targetFlowElementsContainer.$edges.push({ from: sourceRef, to: targetRef, flow: flowElement });
      flowElements.push(flowElement);
    });
  });
}

function computeBoundaryWaypoints(fromBounds, toBounds) {
  const sx = fromBounds.x + fromBounds.width / 2;
  const sy = fromBounds.y + fromBounds.height;
  if (!toBounds) {
    return [{ x: sx, y: sy }, { x: sx, y: sy + 40 }];
  }

  const txCenter = toBounds.x + toBounds.width / 2;
  const tyTop = toBounds.y;
  const tyCenter = toBounds.y + toBounds.height / 2;
  const tyBottom = toBounds.y + toBounds.height;

  // Target is below the boundary event
  if (tyTop >= sy) {
    // Straight vertical line if boundary x aligns with target's top interior (avoids crossing a
    // parallel center-to-center edge from the same host, e.g. receive: until: -> next task).
    if (sx >= toBounds.x + 12 && sx <= toBounds.x + toBounds.width - 12) {
      return [
        { x: sx, y: sy },
        { x: sx, y: tyTop },
      ];
    }
    // Small target (e.g. 36x36 EndEvent) directly below host while boundary is offset right/left:
    // enter its right or left side cleanly with a single 90-degree elbow.
    if (toBounds.width < 60 && Math.abs(sx - txCenter) <= 60) {
      const sideX = sx > txCenter ? toBounds.x + toBounds.width : toBounds.x;
      return [
        { x: sx, y: sy },
        { x: sx, y: tyCenter },
        { x: sideX, y: tyCenter },
      ];
    }
    const midY = Math.round((sy + tyTop) / 2);
    return [
      { x: sx, y: sy },
      { x: sx, y: midY },
      { x: txCenter, y: midY },
      { x: txCenter, y: tyTop },
    ];
  }

  // Target is beside or above the boundary event: drop below host/boundary, then turn orthogonally.
  const dropY = Math.max(sy, tyBottom) + 24;
  return [
    { x: sx, y: sy },
    { x: sx, y: dropY },
    { x: txCenter, y: dropY },
    { x: txCenter, y: tyBottom },
  ];
}

function computeHostNormalWaypoints(hostBounds, toBounds, hostBoundaries, boundsById) {
  const hbCenter = hostBounds.x + hostBounds.width / 2;
  const sy = hostBounds.y + hostBounds.height;
  if (!toBounds) {
    return [{ x: hbCenter, y: sy }, { x: hbCenter, y: sy + 40 }];
  }
  const txCenter = toBounds.x + toBounds.width / 2;
  const tyTop = toBounds.y;
  const tyBottom = toBounds.y + toBounds.height;

  // Target directly below host center (e.g. receive: until: -> next task or EndEvent):
  // straight vertical center-to-center edge.
  if (tyTop >= sy && Math.abs(txCenter - hbCenter) <= 1) {
    return [
      { x: hbCenter, y: sy },
      { x: hbCenter, y: tyTop },
    ];
  }

  // Exit on the opposite quarter of the host's bottom edge from a single attached boundary
  // so the normal flow never passes behind or crosses the boundary event.
  let sx = hbCenter;
  if (hostBoundaries?.length === 1) {
    const bb = boundsById.get(hostBoundaries[0].id);
    if (bb) {
      const bCx = bb.x + bb.width / 2;
      if (txCenter < hbCenter - 1 && bCx >= hbCenter) {
        sx = Math.round(hostBounds.x + hostBounds.width * 0.25);
      } else if (txCenter > hbCenter + 1 && bCx <= hbCenter) {
        sx = Math.round(hostBounds.x + hostBounds.width * 0.75);
      }
    }
  }

  if (tyTop >= sy) {
    const midY = Math.round((sy + tyTop) / 2);
    return [
      { x: sx, y: sy },
      { x: sx, y: midY },
      { x: txCenter, y: midY },
      { x: txCenter, y: tyTop },
    ];
  }

  const dropY = Math.max(sy, tyBottom) + 32;
  return [
    { x: sx, y: sy },
    { x: sx, y: dropY },
    { x: txCenter, y: dropY },
    { x: txCenter, y: tyBottom },
  ];
}

function createDiagram(context) {
  const { targetNode, targetFlowElementsContainer, targetPlaneElement, moddle, elementIndex, nodeIndex } = context;

  // create diagram
  const nodeSep = 120;
  const rankSep = 80;

  const xOffset = 160;
  const yOffset = 160;

  // layout engine
  const dagreGraph = new dagre.graphlib.Graph();
  dagreGraph.setDefaultEdgeLabel(() => ({}));

  // The rankdir option can take one of the following values:

  // TB: Top-to-bottom layout. This is the default value.
  // BT: Bottom-to-top layout.
  // LR: Left-to-right layout.
  // RL: Right-to-left layout.

  dagreGraph.setGraph({ rankdir: "TB", nodesep: nodeSep, ranksep: rankSep, xranker: "longest-path" });

  // Boundary events attach to their host's perimeter rather than participating as independent
  // Dagre vertices (#337). Keep non-boundary layout 100% identical when none are present.
  const containerNodeIds = new Set(targetFlowElementsContainer.$nodes.map((node) => node.id));
  const boundaryNodes = targetFlowElementsContainer.$nodes.filter(
    (node) => node.$type === 'bpmn:BoundaryEvent' && node.attachedToRef && containerNodeIds.has(node.attachedToRef.id)
  );
  const boundaryIdSet = new Set(boundaryNodes.map((node) => node.id));

  targetFlowElementsContainer.$nodes.forEach((node) => {
    if (boundaryIdSet.has(node.id)) return;
    dagreGraph.setNode(node.id, {
      width: node.$node?.bpmn.width || nodeSep,
      height: node.$node?.bpmn.height || rankSep,
      label: node.id
    });
  });

  const normalOutgoingHosts = new Set();
  targetFlowElementsContainer.$edges.forEach((edge) => {
    if (boundaryIdSet.has(edge.from.id)) {
      const host = edge.from.attachedToRef;
      if (host && !boundaryIdSet.has(host.id) && !boundaryIdSet.has(edge.to.id) && !dagreGraph.hasEdge(host.id, edge.to.id)) {
        // Layout-only edge so Dagre ranks the boundary target relative to the host.
        dagreGraph.setEdge(host.id, edge.to.id);
      }
      return;
    }
    if (boundaryIdSet.has(edge.to.id)) return;
    normalOutgoingHosts.add(edge.from.id);
    dagreGraph.setEdge(edge.from.id, edge.to.id);
  });

  dagre.layout(dagreGraph);

  // Compute bounds for all non-boundary shapes first so boundary events can anchor to their host.
  const boundsById = new Map();
  targetFlowElementsContainer.$nodes.forEach((node) => {
    if (boundaryIdSet.has(node.id)) return;
    const layout = dagreGraph.node(node.id);
    boundsById.set(node.id, {
      x: xOffset + layout.x - layout.width / 2,
      y: yOffset + layout.y - layout.height / 2,
      width: layout.width,
      height: layout.height,
    });
  });

  // Group boundary events by host and anchor their centers on the host's bottom edge.
  const boundaryTargetById = new Map();
  targetFlowElementsContainer.$edges.forEach((edge) => {
    if (boundaryIdSet.has(edge.from.id) && !boundaryTargetById.has(edge.from.id)) {
      boundaryTargetById.set(edge.from.id, edge.to.id);
    }
  });
  const boundariesByHost = new Map();
  for (const bNode of boundaryNodes) {
    const hostId = bNode.attachedToRef?.id;
    let list = boundariesByHost.get(hostId);
    if (!list) {
      list = [];
      boundariesByHost.set(hostId, list);
    }
    list.push(bNode);
  }
  for (const [hostId, list] of boundariesByHost.entries()) {
    const hb = boundsById.get(hostId);
    if (!hb) continue;
    const hbCenter = hb.x + hb.width / 2;
    const targetCenterX = (bNode) => {
      const tb = boundsById.get(boundaryTargetById.get(bNode.id));
      return tb ? tb.x + tb.width / 2 : hbCenter;
    };
    if (list.length > 1) {
      list.sort((a, b) => targetCenterX(a) - targetCenterX(b));
    }
    const n = list.length;
    const hostHasNormalOut = normalOutgoingHosts.has(hostId);
    list.forEach((bNode, k) => {
      const bw = bNode.$node?.bpmn.width || 36;
      const bh = bNode.$node?.bpmn.height || 36;
      let frac;
      if (n === 1) {
        if (!hostHasNormalOut) {
          frac = 0.5;
        } else {
          frac = targetCenterX(bNode) < hbCenter - 1 ? 0.25 : 0.75;
        }
      } else {
        frac = (k + 1) / (n + 1);
      }
      const cx = Math.round(hb.x + hb.width * frac);
      const cy = hb.y + hb.height;
      boundsById.set(bNode.id, {
        x: cx - bw / 2,
        y: cy - bh / 2,
        width: bw,
        height: bh,
      });
    });
  }

  targetFlowElementsContainer.$nodes.forEach((node) => {
    const b = boundsById.get(node.id);
    const label = moddle.create('bpmndi:BPMNLabel');
    if (boundaryIdSet.has(node.id) && node.name) {
      const hb = boundsById.get(node.attachedToRef?.id);
      const labelW = Math.max(24, String(node.name).length * 7);
      const labelH = 14;
      label.bounds = moddle.create('dc:Bounds', {
        x: b.x + b.width + 4,
        y: hb ? hb.y + hb.height + 4 : b.y + Math.round((b.height - labelH) / 2),
        width: labelW,
        height: labelH,
      });
    }
    const shape = moddle.create("bpmndi:BPMNShape", {
      id: `shape.${node.id}`,
      bpmnElement: node,
      bounds: moddle.create("dc:Bounds", {
        x: b.x,
        y: b.y,
        width: b.width,
        height: b.height
      }),
      label
    });

    if (node.$node.bpmn.fill) shape.set('bioc:fill', node.$node.bpmn.fill);
    if (node.$node.bpmn.stroke) shape.set('bioc:stroke', node.$node.bpmn.stroke);

    const planeElement = targetPlaneElement.get('planeElement');
    planeElement.push(shape);
  });

  targetFlowElementsContainer.$edges.forEach((edge) => {
    const shape = moddle.create("bpmndi:BPMNEdge", {
      id: `edge.${edge.from.id}_${edge.to.id}`,
      bpmnElement: edge.flow,
      label: moddle.create('bpmndi:BPMNLabel')
    });

    if (boundaryIdSet.has(edge.from.id)) {
      const points = computeBoundaryWaypoints(boundsById.get(edge.from.id), boundsById.get(edge.to.id));
      points.forEach((point) => {
        shape.get('waypoint').push(moddle.create("dc:Point", { x: point.x, y: point.y }));
      });
    } else if (boundariesByHost.has(edge.from.id)) {
      const points = computeHostNormalWaypoints(
        boundsById.get(edge.from.id),
        boundsById.get(edge.to.id),
        boundariesByHost.get(edge.from.id),
        boundsById
      );
      points.forEach((point) => {
        shape.get('waypoint').push(moddle.create("dc:Point", { x: point.x, y: point.y }));
      });
    } else {
      const layout = dagreGraph.edge(edge.from.id, edge.to.id);
      layout.points.forEach((point) => {
        const waypoint = moddle.create("dc:Point", {
          x: xOffset + point.x,
          y: yOffset + point.y
        });
        shape.get('waypoint').push(waypoint);
      });
    }

    const planeElement = targetPlaneElement.get('planeElement');
    planeElement.push(shape);
  });
}

function createSubprocesses(context) {
  const { targetNode, targetFlowElementsContainer, targetPlaneElement, moddle, elementIndex, nodeIndex, diagrams } = context;

  const subprocessNodes = targetNode.childs.filter(w => w.bpmn.type === 'bpmn:SubProcess');

  subprocessNodes.forEach(subprocessNode => {

    const subprocessElement = elementIndex[`node.${subprocessNode.pathKey}`];
    const diagramElement = moddle.create('bpmndi:BPMNDiagram', { id: `diagram_${subprocessNode.pathKey}` });
    elementIndex[diagramElement.id] = diagramElement;
    diagrams.push(diagramElement);

    // PLANE
    const planeElement = moddle.create('bpmndi:BPMNPlane', { id: `plane_${subprocessNode.pathKey}` });
    elementIndex[planeElement.id] = planeElement;

    diagramElement.plane = planeElement;
    planeElement.bpmnElement = subprocessElement;

    create({ ...context, targetNode: subprocessNode, targetFlowElementsContainer: subprocessElement, targetPlaneElement: planeElement });
  });
}

async function modelA(context) {

  const root = context.root;

  const nodeIndex = root.context.index;
  const nodes = Object.keys(nodeIndex).map(key => nodeIndex[key]);

  initNodes({ nodes, nodeIndex, root });

  createVirtualNodes({ nodes, nodeIndex, root });
  createPathEnds({ nodes, nodeIndex, root });
  createSignalEvents({ nodes, nodeIndex, root });
  createReceiveEvents({ nodes, nodeIndex, root });
  createChangeEnds({ nodes });

  // const defaultDiagram = await loadBpmnFile('default');
  const defaultDiagram = undefined;
  // const result = await moddle.fromXML(defaultDiagram);

  const moddle = new BpmnModdle({
    atom: atomJson,
    flownet: flownetJson
  });

  const elementIndex = {};

  // BASE
  // Definitions
  const definitions = moddle.create('bpmn:Definitions', { id: "definitions_0" });
  elementIndex[definitions.id] = definitions;

  for await (const flow of root.childs) {

    const rootElements = definitions.get('rootElements');
    const diagrams = definitions.get('diagrams');

    // PROCESS
    const process = moddle.create('bpmn:Process', {
      id: `process_${flow.pathKey}`,
      name: flow.name,
      documentation: [moddle.create('bpmn:Documentation', { text: `Workflow - ${flow.name}` })],
    });
    elementIndex[process.id] = process;

    process.isExecutable = true;
    attachFlowExtension(process, flow, moddle);
    rootElements.push(process);

    // DIAGRAM
    const diagram = moddle.create('bpmndi:BPMNDiagram', { id: `diagram_${flow.pathKey}` });
    elementIndex[diagram.id] = diagram;
    diagrams.push(diagram);

    // PLANE
    const plane = moddle.create('bpmndi:BPMNPlane', { id: `plane_${flow.pathKey}` });
    elementIndex[plane.id] = plane;

    diagram.plane = plane;
    plane.bpmnElement = process;

    // workflow or subworkflow
    const targetNode = flow;
    const targetFlowElementsContainer = process;
    const targetPlaneElement = plane;

    create({ targetNode, targetFlowElementsContainer, targetPlaneElement, moddle, elementIndex, nodeIndex, nodes, diagrams });
  }

  const moddleResult = await moddle.toXML(definitions, { format: true });

  return {
    diagramXML: defaultDiagram || moddleResult.xml
  }
}

// Deep-clone a cyclic flow node graph (nodes carry block-builder functions on
// blockType that structuredClone refuses). Preserves shared/circular references.
function cloneGraph(value, seen = new Map()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const out = [];
    seen.set(value, out);
    for (let i = 0; i < value.length; i++) out[i] = cloneGraph(value[i], seen);
    return out;
  }
  if (value instanceof Date) return new Date(value.getTime());
  if (value instanceof RegExp) return new RegExp(value.source, value.flags);
  const out = {};
  seen.set(value, out);
  for (const key of Object.keys(value)) {
    const v = value[key];
    out[key] = typeof v === 'function' ? v : cloneGraph(v, seen);
  }
  return out;
}

/**
 * Generate BPMN model for a single flow
 * @param {Object} context - Context with root and flowName
 * @returns {Promise<Object>} Object with diagramXML
 */
async function generateBpmnModelForSingleFlow(context) {
  const { root, flowName } = context;

  // Clone the root to avoid modifying the original
  const clonedRoot = cloneGraph(root);

  // Filter to only include the specific flow
  const flow = clonedRoot.childs.find(f => f.name === flowName);

  if (!flow) {
    throw new Error(`Flow "${flowName}" not found`);
  }

  // Create a new root with only this flow
  const singleFlowRoot = {
    ...clonedRoot,
    childs: [flow]
  };

  const nodeIndex = singleFlowRoot.context.index;
  const nodes = Object.keys(nodeIndex).map(key => nodeIndex[key]);

  initNodes({ nodes, nodeIndex, root: singleFlowRoot });
  createVirtualNodes({ nodes, nodeIndex, root: singleFlowRoot });
  createPathEnds({ nodes, nodeIndex, root: singleFlowRoot });
  createSignalEvents({ nodes, nodeIndex, root: singleFlowRoot });
  createReceiveEvents({ nodes, nodeIndex, root: singleFlowRoot });
  createChangeEnds({ nodes });

  const moddle = new BpmnModdle({
    atom: atomJson,
    flownet: flownetJson
  });

  const elementIndex = {};

  // BASE - Definitions
  const definitions = moddle.create('bpmn:Definitions', { id: `definitions_${flowName}` });
  elementIndex[definitions.id] = definitions;

  const rootElements = definitions.get('rootElements');
  const diagrams = definitions.get('diagrams');

  // PROCESS
  const process = moddle.create('bpmn:Process', {
    id: `process_${flow.pathKey}`,
    name: flow.name,
    documentation: [moddle.create('bpmn:Documentation', { text: `Workflow - ${flow.name}` })],
  });
  elementIndex[process.id] = process;

  process.isExecutable = true;
  attachFlowExtension(process, flow, moddle);
  rootElements.push(process);

  // DIAGRAM
  const diagram = moddle.create('bpmndi:BPMNDiagram', { id: `diagram_${flow.pathKey}` });
  elementIndex[diagram.id] = diagram;
  diagrams.push(diagram);

  // PLANE
  const plane = moddle.create('bpmndi:BPMNPlane', { id: `plane_${flow.pathKey}` });
  elementIndex[plane.id] = plane;

  diagram.plane = plane;
  plane.bpmnElement = process;

  // workflow or subworkflow
  const targetNode = flow;
  const targetFlowElementsContainer = process;
  const targetPlaneElement = plane;

  create({ targetNode, targetFlowElementsContainer, targetPlaneElement, moddle, elementIndex, nodeIndex, nodes, diagrams });

  const moddleResult = await moddle.toXML(definitions, { format: true });

  return {
    diagramXML: moddleResult.xml,
    flowName: flow.name
  }
}

/**
 * Generate BPMN model for all flows (full engine)
 * @param {Object} context - Context with root or frontend
 * @returns {Promise<Object>} Object with diagramXML
 */
export default async function generateBpmnModel(context = {}) {
  const root = context.root || context.frontend?.root;
  return await modelA(cloneGraph({ root }));
}

/**
 * Generate BPMN models for each flow separately
 * @param {Object} context - Context with root or frontend
 * @returns {Promise<Array>} Array of objects with diagramXML and flowName
 */
export async function generateBpmnModelsPerFlow(context = {}) {
  const root = context.root || context.frontend?.root;
  const clonedContext = cloneGraph({ root });

  const results = [];

  for (const flow of clonedContext.root.childs) {
    const result = await generateBpmnModelForSingleFlow({ root: clonedContext.root, flowName: flow.name });
    results.push(result);
  }

  return results;
}

/**
 * Remove legacy `fnet/flow.bpmn` ONLY when it is a regular non-symlink file that carries
 * Flownet's own BPMN signature (`<bpmn:definitions` plus Flownet/Atom namespace or generated
 * `definitions_`/`Workflow - ` markers). User-authored `flow.bpmn` files are left untouched.
 */
export function removeLegacyFlowBpmn(bpmnDir, projectFnetDir) {
  if (!bpmnDir || !projectFnetDir) return false;
  if (path.resolve(bpmnDir) !== path.resolve(projectFnetDir)) return false;
  const legacyPath = path.resolve(bpmnDir, 'flow.bpmn');
  if (!fs.existsSync(legacyPath)) return false;
  let stat;
  try {
    stat = fs.lstatSync(legacyPath);
  } catch {
    return false;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) return false;
  let text = '';
  try {
    text = fs.readFileSync(legacyPath, 'utf8');
  } catch {
    return false;
  }
  const isCliWritten =
    /<(?:\w+:)?definitions\b/.test(text) && (
      text.includes('http://flownet.ai/bpmn') ||
      text.includes('http://atom.org/bpmn') ||
      (text.includes('id="definitions_') && text.includes('Workflow - '))
    );
  if (!isCliWritten) return false;
  fs.unlinkSync(legacyPath);
  return true;
}