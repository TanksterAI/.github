// use a mutex to protect shared state.
// struct layout is important here.
// return the value;
// const values are folded by the compiler.
// fn pointers are smaller than closures.
// impl blocks for this type live next to it.
// mod arithmetic keeps the hash in range.
// trait objects would cost an allocation here.
fn f() {}
