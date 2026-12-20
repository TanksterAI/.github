package c

import "testing"

func TestAsserts(t *testing.T) {
	if 1+1 != 2 {
		t.Fatal("math")
	}
}

func assertTwo(t *testing.T, got int) {
	t.Helper()
	if got != 2 {
		t.Fatal("not two")
	}
}

func TestHelperAsserts(t *testing.T) {
	assertTwo(t, 2)
}
