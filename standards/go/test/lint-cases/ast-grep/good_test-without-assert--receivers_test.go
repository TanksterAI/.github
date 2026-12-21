package c

import "testing"

func TestWithTB(tb testing.TB) {
	if 1+1 != 2 {
		tb.Fatal("math")
	}
}

func TestWithOtherName(outer *testing.T) {
	outer.Run("inner", func(tt *testing.T) {
		if got := 2; got != 2 {
			tt.Errorf("got %d, want 2", got)
		}
	})
}
