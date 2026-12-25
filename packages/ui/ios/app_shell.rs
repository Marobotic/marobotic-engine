//! The iPhone's web view, made to behave like an app and not like Safari (Maro, 2026-12-25: "these are meant to be
//! apps, not browsers"). `install` runs once from each app's setup, on its web view:
//! - no bar with arrows and Done over the keyboard (Safari's form bar);
//! - the keyboard makes the web view shorter instead of covering it, so a focused field never pushes the page up
//!   under the clock;
//! - no link previews, no swipe back or forward, no rubber band on the page itself.
//! `copy` puts text on the clipboard; with `seconds` iOS throws it away by itself. Clearing it from the page meant
//! reading it first, and that asks "Allow Paste".
//! Used by path from the apps' src-tauri (Tasks keeps a copy). Plain Objective-C calls: nothing to add to Xcode.
use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject, ClassBuilder, Sel};
use objc2::{class, msg_send, sel};
use objc2_foundation::{NSRect, NSString};
use std::ptr::{NonNull, null_mut};

#[link(name = "UIKit", kind = "framework")]
unsafe extern "C" {
    static UIKeyboardWillChangeFrameNotification: &'static NSString;
    static UIKeyboardWillHideNotification: &'static NSString;
    static UIKeyboardFrameEndUserInfoKey: &'static NSString;
    static UIPasteboardOptionExpirationDate: &'static NSString;
}

extern "C-unwind" fn no_bar(_: *mut AnyObject, _: Sel) -> *mut AnyObject {
    null_mut()
}

/// `webview`: the WKWebView from `with_webview(|w| ...inner())`, on the main thread. It lives as long as the app.
pub fn install(webview: *mut std::ffi::c_void) {
    let view = webview.cast::<AnyObject>();
    if view.is_null() {
        return;
    }
    unsafe {
        let _: () = msg_send![view, setAllowsLinkPreview: false];
        let _: () = msg_send![view, setAllowsBackForwardNavigationGestures: false];
        let scroll: *mut AnyObject = msg_send![view, scrollView];
        let _: () = msg_send![scroll, setBounces: false];
        hide_bar(scroll);
    }
    fit_above_keyboard(view as usize);
}

/// WebKit's content view draws the bar as its inputAccessoryView: it gets a subclass that has none.
unsafe fn hide_bar(scroll: *mut AnyObject) {
    unsafe {
        let subviews: *mut AnyObject = msg_send![scroll, subviews];
        let count: usize = msg_send![subviews, count];
        for i in 0..count {
            let v: *mut AnyObject = msg_send![subviews, objectAtIndex: i];
            let base = (*v).class();
            if !base.name().to_string_lossy().starts_with("WKContent") {
                continue;
            }
            let name = c"WKContentViewWithoutBar";
            let class = AnyClass::get(name).or_else(|| {
                let mut b = ClassBuilder::new(name, base)?;
                b.add_method(sel!(inputAccessoryView), no_bar as extern "C-unwind" fn(_, _) -> _);
                Some(b.register())
            });
            if let Some(class) = class {
                AnyObject::set_class(&*v, class);
                let _: () = msg_send![v, reloadInputViews];
            }
            return;
        }
    }
}

fn fit_above_keyboard(view: usize) {
    for (name, hides) in unsafe { [(UIKeyboardWillChangeFrameNotification, false), (UIKeyboardWillHideNotification, true)] } {
        let block = RcBlock::new(move |note: NonNull<AnyObject>| unsafe {
            let view = view as *mut AnyObject;
            let parent: *mut AnyObject = msg_send![view, superview];
            if parent.is_null() {
                return;
            }
            let all: NSRect = msg_send![parent, bounds];
            let mut covered = 0.0;
            if !hides {
                let info: *mut AnyObject = msg_send![note.as_ptr(), userInfo];
                let end: *mut AnyObject = msg_send![info, objectForKey: UIKeyboardFrameEndUserInfoKey];
                if !end.is_null() {
                    let keys: NSRect = msg_send![end, CGRectValue];
                    let keys: NSRect = msg_send![parent, convertRect: keys, fromView: null_mut::<AnyObject>()];
                    // only a keyboard that sits at the bottom takes room; one that floats or is a real one takes none
                    if keys.size.width >= all.size.width - 1.0 {
                        covered = (all.size.height - keys.origin.y).clamp(0.0, all.size.height * 0.75);
                    }
                }
            }
            let mut frame = all;
            frame.size.height -= covered;
            let now: NSRect = msg_send![view, frame];
            if (now.size.height - frame.size.height).abs() > 0.5 {
                let _: () = msg_send![view, setFrame: frame];
            }
        });
        unsafe {
            let center: *mut AnyObject = msg_send![class!(NSNotificationCenter), defaultCenter];
            // the center keeps the block and its observer for good, as long as the app
            let _: Option<Retained<AnyObject>> = msg_send![
                center,
                addObserverForName: name,
                object: null_mut::<AnyObject>(),
                queue: null_mut::<AnyObject>(),
                usingBlock: &*block
            ];
        }
    }
}

/// On the main thread.
#[allow(dead_code)]
pub fn copy(text: &str, seconds: Option<f64>) {
    unsafe {
        let board: *mut AnyObject = msg_send![class!(UIPasteboard), generalPasteboard];
        let value = NSString::from_str(text);
        let item: Retained<AnyObject> =
            msg_send![class!(NSDictionary), dictionaryWithObject: &*value, forKey: &*NSString::from_str("public.utf8-plain-text")];
        let items: Retained<AnyObject> = msg_send![class!(NSArray), arrayWithObject: &*item];
        let options: Retained<AnyObject> = match seconds {
            Some(s) => {
                let until: Retained<AnyObject> = msg_send![class!(NSDate), dateWithTimeIntervalSinceNow: s];
                msg_send![class!(NSDictionary), dictionaryWithObject: &*until, forKey: UIPasteboardOptionExpirationDate]
            }
            None => msg_send![class!(NSDictionary), dictionary],
        };
        let _: () = msg_send![board, setItems: &*items, options: &*options];
    }
}
