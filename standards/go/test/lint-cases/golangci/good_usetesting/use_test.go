package use

import "testing"

func TestDir(t *testing.T) {
	t.Parallel()
	if t.TempDir() == "" {
		t.Fatal("empty")
	}
}
