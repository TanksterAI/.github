package unparam

func parse(raw string) (int, error) {
	if raw == "" {
		return 0, nil
	}
	return len(raw), nil
}

// Size uses parse, whose error is always nil.
func Size(raw string) int {
	n, err := parse(raw)
	if err != nil {
		return 0
	}
	return n
}
