import { Clock, Effect } from "effect";
import { DateTime } from "luxon";

/** Now, from Effect's clock, so that a test's `TestClock` sets it. Read it here, never with luxon's `DateTime.now()`. */
export const currentDateTime: Effect.Effect<DateTime> = Effect.map(Clock.currentTimeMillis, (millis) =>
	DateTime.fromMillis(millis),
);
