// BLOCK: /main/p/p_retryable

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

          engine?.step?.("/main/p/p_retryable");

          const lib = B_1_subworkflow;

          const Workflow = lib;

          const workflow = new Workflow({ engine, flow, caller: c });
          const callLib = workflow.run.bind(workflow);

          const callArgs = { params: { a: [1, 2, { b: v.c }] } };

          const result = Array.isArray(callArgs)
            ? await callLib.apply(_this, callArgs)
            : await callLib(callArgs);

          resolve();
        } catch (error) {
          reject(error);
        }
      })();
    });
  };

  Object.freeze(this);
}

Block.TypeId = "b5f70b30-bef7-b24e-cf21-67fa36a595b0";
Block.ParentTypeId = "2323a33c-d9e9-7905-18b4-6ec105d5e14d";
Block.IndexKey = "/main/p/p_retryable";
