package nolint

// Value silences a linter that has nothing to say.
func Value() int { //nolint:errcheck // nothing here returns an error
	return 1
}
