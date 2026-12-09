import * as Schema from "effect/Schema";

/**
 * How old a value the server cached is. A cache that answers with an expired value while it
 * reads again sends this beside the value, so the page can say when it was read and that a
 * newer one is on the way.
 */
export const DataFreshness = Schema.Struct({
  /** Epoch milliseconds when the shown value was last read successfully. */
  updatedAt: Schema.Number,
  /** A read for a newer value is running; the client asks again or waits for the push. */
  refreshing: Schema.Boolean,
  /** Why the last read failed. The value stays the last good one, so this explains its age. */
  refreshError: Schema.optional(Schema.String),
});
export type DataFreshness = typeof DataFreshness.Type;
