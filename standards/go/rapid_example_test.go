package clamp_test

import (
	"testing"

	"pgregory.net/rapid"

	"example.com/fixture/clamp"
)

// The shape of a property test: describe an input space, then state what must
// always hold. rapid shrinks a failure to the smallest input and records it
// under testdata/rapid, which is committed as a permanent regression test.
func TestClampIsIdempotent(t *testing.T) {
	t.Parallel()

	rapid.Check(t, func(t *rapid.T) {
		low := rapid.IntRange(-1000, 1000).Draw(t, "low")
		span := rapid.IntRange(0, 1000).Draw(t, "span")
		value := rapid.Int().Draw(t, "value")

		once := clamp.Clamp(value, clamp.Bounds{Low: low, High: low + span})
		twice := clamp.Clamp(once, clamp.Bounds{Low: low, High: low + span})

		if once != twice {
			t.Fatalf("clamp is not idempotent: %d then %d", once, twice)
		}
	})
}
