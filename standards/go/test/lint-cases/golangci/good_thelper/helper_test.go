package helper

import "testing"

func assertEqual(t *testing.T, a, b int) {
	t.Helper()
	if a != b {
		t.Fatal("different")
	}
}

func TestSame(t *testing.T) {
	t.Parallel()
	assertEqual(t, 1, 1)
}
