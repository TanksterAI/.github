package serial

import "testing"

func TestSerial(t *testing.T) {
	t.Parallel()
	if 1+1 != 2 {
		t.Fatal("math")
	}
}
