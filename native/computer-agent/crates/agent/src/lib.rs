//! What every Rust agent is made of, whatever the desktop: the HTTP API and its server, the pictures, the waits, the
//! conversation, the model menu, the sign-in and AnywhereComputer's mark. A platform brings a Desktop (client/win, client/linux).

pub mod wire;
pub mod lang;
pub mod app_name;
pub mod transcript;
pub mod frame;
pub mod picture;
pub mod keys;
pub mod action;
pub mod hand;
pub mod pose;
pub mod mark;
pub mod loudness;
pub mod rest;
pub mod controls;
pub mod desktop;
pub mod duplex;
pub mod push;
pub mod http;
pub mod inbox;
pub mod sign_in;
pub mod model_menu;
pub mod agent;
pub mod fake;
pub mod launch;
