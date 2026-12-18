import { createApp } from './api.mjs';
import { createStore } from './store.mjs';

export default {
  fetch(request, env) {
    const store = createStore({
      async batch(commands) {
        const results = await env.DB.batch(commands.map(([sql, ...values]) => env.DB.prepare(sql).bind(...values)));
        return results.map(result => result.meta.changes);
      },
      async all(sql, ...values) {
        return (await env.DB.prepare(sql).bind(...values).all()).results;
      },
      async run(sql, ...values) {
        return (await env.DB.prepare(sql).bind(...values).run()).meta.changes;
      }
    });
    return createApp({ store, secret: env.PLANNER_PASSWORD, assets: req => env.ASSETS.fetch(req) })(request);
  }
};
