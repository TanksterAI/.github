package unparam

import "errors"

var errEmpty = errors.New("empty input")

func parse(raw string) (int, error) {
	if raw == "" {
		return 0, errEmpty
	}
	return len(raw), nil
}

// Size uses parse, and falls back to zero when parse reports an error.
func Size(raw string) int {
	n, err := parse(raw)
	if err != nil {
		return 0
	}
	return n
}
