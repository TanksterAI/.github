extern "C" {
    fn declared(a: u8, b: u8, c: u8);
}

extern "system" {
    pub fn also(a: u8, b: u8, c: u8) -> u8;
}
