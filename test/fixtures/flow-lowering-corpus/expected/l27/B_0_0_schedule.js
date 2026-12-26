// BLOCK: /main/s

import Message from "../../core/message.js";

// SCHEDULED CHILD: /main/s/s_scheduled
import B_0_0_0_assign from "./B_0_0_0_assign.js";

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

          engine?.step?.("/main/s");

          // Schedule configuration
          const cronExpression = v.cron;
          const timezone = v.tz;
          const enabled = true;

          // Check if schedule is enabled
          if (enabled) {
            // Import node-cron for scheduling
            const cron = await import("node-cron");

            // Validate cron expression
            if (!cron.validate(cronExpression)) {
              reject(new Error(`Invalid cron expression: ${cronExpression}`));
              return;
            }

            // Get child block (the scheduled task)

            const scheduledTask = new B_0_0_0_assign({
              parent: _this,
              engine: engine,
              flow: flow,
            });

            // Schedule the task with optional timezone
            const scheduleOptions = timezone ? { timezone } : {};
            const task = cron.schedule(
              cronExpression,
              async () => {
                if (engine?.signal?.aborted) {
                  task.stop();
                  return;
                }
                try {
                  await scheduledTask.run();
                } catch (error) {
                  console.error(`Scheduled task '/main/s' failed:`, error);
                }
              },
              scheduleOptions,
            );

            // Start the scheduled task
            task.start();
            const activeSchedules = (globalThis[
              Symbol.for("fnet.schedules")
            ] ||= new Set());
            activeSchedules.add(task);
            const origStop = task.stop?.bind(task);
            if (origStop) {
              task.stop = (...stopArgs) => {
                activeSchedules.delete(task);
                return origStop(...stopArgs);
              };
            }
            engine?.signal?.addEventListener?.("abort", () => task.stop(), {
              once: true,
            });

            // Store task reference for potential cleanup
            flow.set("/main/s_task", task);
          }

          resolve();
        } catch (error) {
          reject(error);
        }
      })();
    });
  };

  Object.freeze(this);
}

Block.TypeId = "ccdaedf7-b916-8c8d-b2a8-58c496334d42";
Block.ParentTypeId = "f7c52b59-ff2a-8f45-b60a-4ee53e5d1e77";
Block.IndexKey = "/main/s";
