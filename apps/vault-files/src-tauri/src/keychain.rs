// The iPhone's Keychain: items that stay on this device. `face`: reading one brings up Face ID (or the iPhone's passcode
// when Face ID fails). Adapted from apps/vault/src-tauri/src/quick_unlock.rs.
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

#[link(name = "Security", kind = "framework")]
extern "C" {
    // The line under the app's name on the Face ID / passcode sheet.
    static kSecUseOperationPrompt: CFStringRef;
    static kSecAttrAccessible: CFStringRef;
}
const USER_CANCELED: OSStatus = -128;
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

/// Errors: "cancelled", "gone" (nothing saved any more), or a message to show.
pub fn open(service: &str, prompt: Option<&str>) -> Result<Vec<u8>, String> {
    let mut query = item(service);
    unsafe {
        query.push((key(kSecReturnData), CFBoolean::true_value().as_CFType()));
        if let Some(p) = prompt {
            query.push((key(kSecUseOperationPrompt), CFString::new(p).as_CFType()));
        }
    }
    let mut out: CFTypeRef = std::ptr::null();
    match unsafe { SecItemCopyMatching(CFDictionary::from_CFType_pairs(&query).as_concrete_TypeRef(), &mut out) } {
        0 if !out.is_null() => Ok(unsafe { CFData::wrap_under_create_rule(out as CFDataRef) }.bytes().to_vec()),
        USER_CANCELED => Err("cancelled".into()),
        ITEM_NOT_FOUND => Err("gone".into()),
        s => Err(format!("Face ID didn't open it (error {s}).")),
    }
}
