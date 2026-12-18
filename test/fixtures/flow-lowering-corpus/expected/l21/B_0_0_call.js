// BLOCK: /main/c

import Message from "../../core/message.js";

// LIBRARY: /helper
import { default as B_1_subworkflow } from "../B_1_subworkflow.js";

export default function Block(context) {
  if (this.constructor !== Block) throw Error(Message.USE_CONSTRUCTOR);

  this.context = context;

  const { engine, flow, caller, error } = context || {};

  const _this = this;

  this.run = function () {
    const args = Array.from(arguments);
    const input = arguments[0];

    return new Promise((resolve, reject) => {
      (async () => {
        try {
          const v = flow.get();

          const m = null;

          const form = null;

          const c = {
            caller,
            resolve,
            reject,
            args,
            get form() {
              return form || caller?.form;
            },

            get module() {
              return m || caller?.module;
            },

            get for() {
              // Proxy pattern for nested loop variable resolution with closure semantics
              // Inner loops shadow outer loops, but parent scope is accessible via fallback
              return caller?.for || {};
            },
          };

          if (engine?.signal?.aborted)
            throw Object.assign(new Error("The run was stopped."), {
              code: "RUN_STOPPED",
            });

          engine?.step?.("/main/c");

          const lib = B_1_subworkflow;

          const Workflow = lib;

          const workflow = new Workflow({ engine, flow, caller: c });
          const callLib = workflow.run.bind(workflow);

          const callArgs = {
            params: {
              name: v.name,
              list: [c.for.i, { k: 1 }],
              total: v.a + v.b,
            },
          };

          const result = Array.isArray(callArgs)
            ? await callLib.apply(_this, callArgs)
            : await callLib(callArgs);

          flow.set("out", result.value);

          resolve();
        } catch (error) {
          reject(error);
        }
      })();
    });
  };

  Object.freeze(this);
}

Block.TypeId = "21400552-66d1-6d35-c84c-1a267473a999";
Block.ParentTypeId = "f7c52b59-ff2a-8f45-b60a-4ee53e5d1e77";
Block.IndexKey = "/main/c";
