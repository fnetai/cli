// BLOCK: /main/s/s_scheduled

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

          engine?.step?.("/main/s/s_scheduled");

          flow.set("x", 1);

          resolve();
        } catch (error) {
          reject(error);
        }
      })();
    });
  };

  Object.freeze(this);
}

Block.TypeId = "2d4baedd-62ee-e01a-9330-185f166359d8";
Block.ParentTypeId = "ccdaedf7-b916-8c8d-b2a8-58c496334d42";
Block.IndexKey = "/main/s/s_scheduled";
