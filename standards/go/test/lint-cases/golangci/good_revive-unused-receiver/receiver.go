package receiver

// Box holds nothing.
type Box struct{}

// Name does not need its receiver, so the receiver is unnamed.
func (Box) Name() string {
	return "box"
}
