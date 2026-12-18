// BLOCK: /main/a

import Message from "../../core/message.js";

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

          engine?.step?.("/main/a");

          flow.set("o", { "<<": { k: "plain", m: v.m }, z: 0, k: 9 * 9 });

          resolve();
        } catch (error) {
          reject(error);
        }
      })();
    });
  };

  Object.freeze(this);
}

Block.TypeId = "8ae410e7-b7b0-cca1-45e2-3b68ef8e278e";
Block.ParentTypeId = "4949beb3-e835-54e8-27a3-2f0e3c5a9a92";
Block.IndexKey = "/main/a";
