pub mod claude;
pub mod codex;
pub mod dsh;

use crate::core::LiveEventInput;

#[derive(Clone, Debug)]
pub struct Emission {
    pub item: LiveEventInput,
    pub sid: String,
    pub name: String,
}
