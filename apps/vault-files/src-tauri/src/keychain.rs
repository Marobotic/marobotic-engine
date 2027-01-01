// The iPhone's Keychain: items that stay on this device. `face`: only Face ID (or the iPhone's passcode, when Face ID
// fails) opens it, and `open_face` (screen.m) asks for that.
use core_foundation::base::{CFType, TCFType};
use core_foundation::boolean::CFBoolean;
use core_foundation::data::CFData;
use core_foundation::dictionary::CFDictionary;
use core_foundation::string::CFString;
use core_foundation_sys::base::{CFTypeRef, OSStatus};
use core_foundation_sys::data::CFDataRef;
use core_foundation_sys::string::CFStringRef;
use security_framework_sys::access_control::{kSecAccessControlUserPresence, kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, SecAccessControlCreateWithFlags};
use security_framework_sys::item::{kSecAttrAccessControl, kSecAttrAccount, kSecAttrService, kSecClass, kSecClassGenericPassword, kSecReturnData, kSecValueData};
use security_framework_sys::keychain_item::{SecItemAdd, SecItemCopyMatching, SecItemDelete};
use std::ffi::{c_char, c_int, c_void, CStr, CString};

#[link(name = "Security", kind = "framework")]
extern "C" {
    static kSecAttrAccessible: CFStringRef;
}
const ITEM_NOT_FOUND: OSStatus = -25300;

fn key(k: CFStringRef) -> CFString {
    unsafe { CFString::wrap_under_get_rule(k) }
}
fn item(service: &str) -> Vec<(CFString, CFType)> {
    unsafe {
        vec![
            (key(kSecClass), key(kSecClassGenericPassword).as_CFType()),
            (key(kSecAttrService), CFString::new(service).as_CFType()),
            (key(kSecAttrAccount), CFString::new("vault-files").as_CFType()),
        ]
    }
}

pub fn clear(service: &str) {
    unsafe { SecItemDelete(CFDictionary::from_CFType_pairs(&item(service)).as_concrete_TypeRef()) };
}

pub fn save(service: &str, secret: &[u8], face: bool) -> Result<(), String> {
    clear(service);
    let mut add = item(service);
    unsafe {
        if face {
            let access = SecAccessControlCreateWithFlags(std::ptr::null(), kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly as CFTypeRef, kSecAccessControlUserPresence, std::ptr::null_mut());
            if access.is_null() {
                return Err("The Keychain couldn't be locked with Face ID.".into());
            }
            add.push((key(kSecAttrAccessControl), CFType::wrap_under_create_rule(access as CFTypeRef)));
        } else {
            add.push((key(kSecAttrAccessible), key(kSecAttrAccessibleWhenUnlockedThisDeviceOnly).as_CFType()));
        }
        add.push((key(kSecValueData), CFData::from_buffer(secret).as_CFType()));
    }
    match unsafe { SecItemAdd(CFDictionary::from_CFType_pairs(&add).as_concrete_TypeRef(), std::ptr::null_mut()) } {
        0 => Ok(()),
        s => Err(format!("The Keychain refused it (error {s}). Is a passcode set on this iPhone?")),
    }
}

pub fn open(service: &str) -> Result<Vec<u8>, String> {
    let mut query = item(service);
    unsafe {
        query.push((key(kSecReturnData), CFBoolean::true_value().as_CFType()));
    }
    let mut out: CFTypeRef = std::ptr::null();
    match unsafe { SecItemCopyMatching(CFDictionary::from_CFType_pairs(&query).as_concrete_TypeRef(), &mut out) } {
        0 if !out.is_null() => Ok(unsafe { CFData::wrap_under_create_rule(out as CFDataRef) }.bytes().to_vec()),
        ITEM_NOT_FOUND => Err("gone".into()),
        s => Err(format!("The Keychain didn't open it (error {s}).")),
    }
}

/// Errors: "cancelled", "gone" (nothing saved any more), or a message to show. Waits for the person: not on the main thread.
pub fn open_face(service: &str, prompt: &str) -> Result<String, String> {
    extern "C" {
        fn vf_face_open(service: *const c_char, prompt: *const c_char, what: *mut c_int, code: *mut c_int) -> *mut c_char;
        fn free(p: *mut c_void);
    }
    let (service, prompt) = (CString::new(service).unwrap(), CString::new(prompt).unwrap());
    let (mut what, mut code) = (3, 0);
    unsafe {
        let p = vf_face_open(service.as_ptr(), prompt.as_ptr(), &mut what, &mut code);
        if p.is_null() {
            return Err(match what {
                1 => "cancelled".into(),
                2 => "gone".into(),
                _ => format!("Face ID didn't open it (error {code})."),
            });
        }
        let text = CStr::from_ptr(p).to_string_lossy().into_owned();
        free(p.cast());
        Ok(text)
    }
}
