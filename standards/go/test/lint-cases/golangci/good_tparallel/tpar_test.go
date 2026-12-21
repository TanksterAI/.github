package tpar

import "testing"

func TestGroup(t *testing.T) {
	t.Parallel()
	t.Run("one", func(t *testing.T) {
		t.Parallel()
	})
}
