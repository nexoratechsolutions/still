/// <reference types="@cloudflare/workers-types" />
/** Still adapter variant: bindings helpers only (no AI module). */

import { StillBindings } from "./bindings.js";
import { StillActorFx } from "./do-fx.js";

export { AreaWatch, AggregateWatch } from "./do-base.js";

export class StillActor extends StillActorFx {
  private bindingsCache: StillBindings | null = null;

  protected override get bindings(): StillBindings {
    if (!this.bindingsCache) {
      this.bindingsCache = new StillBindings(this.env as unknown as Record<string, unknown>, this.fxBindingsDeps);
    }
    return this.bindingsCache;
  }
}
