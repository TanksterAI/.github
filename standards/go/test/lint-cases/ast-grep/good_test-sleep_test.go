package c

import "testing"

func TestDoesNotWait(t *testing.T) {
	if 1 != 1 {
		t.Fatal("math")
	}
}
