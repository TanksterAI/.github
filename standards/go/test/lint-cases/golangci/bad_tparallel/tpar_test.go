package tpar

import "testing"

func TestGroup(t *testing.T) {
	t.Run("one", func(t *testing.T) {
		t.Parallel()
	})
}
