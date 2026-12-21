package c

import "testing"

func TestAsserts(t *testing.T) {
	if 1+1 != 2 {
		t.Fatal("math")
	}
}

func TestDirectAssert(t *testing.T) {
	if got := 2; got != 2 {
		t.Errorf("got %d, want 2", got)
	}
}
