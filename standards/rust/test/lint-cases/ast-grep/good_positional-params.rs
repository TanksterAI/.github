struct S;
impl S {
    fn m(&self, a: u8, b: u8) {}
}

impl Outside for S {
    fn given(&self, a: u8, b: u8, c: u8) {}
}

pub extern "C" fn callback(a: u8, b: u8, c: u8) {}

fn f(a: u8, b: u8) {
    let g = |a, b, c| a;
}
