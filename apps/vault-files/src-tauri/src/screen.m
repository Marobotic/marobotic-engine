// What the iPhone's own toolkit does for the page: one Face ID check, and the clock out of a photo's way.
// @import, not #import: it tells Xcode to link the framework as well, which a line in build.rs doesn't.
@import Foundation;
@import LocalAuthentication;
@import Security;
@import UIKit;
@import WebKit;

/// One check, then the item is read with that same check, so iOS asks once. It waits until the app is in front, and asks
/// again by itself when iOS cuts it short while the app is opening. Reading the item right at the start came back with an
/// error instead of Face ID (Maro, 2027-01-01; the same in Vault, 2026-12-14).
/// what: 0 opened (the caller frees the text), 1 the person said no, 2 nothing is saved any more, 3 `code` says why not.
/// Waits for the person, so never on the main thread.
char *vf_face_open(const char *service, const char *prompt, int *what, int *code) {
    NSString *reason = @(prompt);
    for (int i = 0; i < 40; i++) {
        __block BOOL front = NO;
        dispatch_sync(dispatch_get_main_queue(), ^{ front = UIApplication.sharedApplication.applicationState == UIApplicationStateActive; });
        if (front) break;
        [NSThread sleepForTimeInterval:0.1];
    }
    *what = 3;
    LAContext *check;
    for (int i = 1; ; i++) {
        check = [LAContext new];
        __block NSError *no = nil;
        __block BOOL yes = NO;
        dispatch_semaphore_t done = dispatch_semaphore_create(0);
        [check evaluatePolicy:LAPolicyDeviceOwnerAuthentication localizedReason:reason reply:^(BOOL ok, NSError *e) { yes = ok; no = e; dispatch_semaphore_signal(done); }];
        dispatch_semaphore_wait(done, DISPATCH_TIME_FOREVER);
        if (yes) break;
        *code = (int)no.code;
        BOOL cut = no.code == LAErrorSystemCancel || no.code == LAErrorAppCancel || no.code == LAErrorNotInteractive;
        if (cut && i < 3) { [NSThread sleepForTimeInterval:0.6]; continue; }
        if (no.code == LAErrorUserCancel) *what = 1;
        return NULL;
    }
    CFTypeRef out = NULL;
    OSStatus s = SecItemCopyMatching((__bridge CFDictionaryRef)@{
        (id)kSecClass: (id)kSecClassGenericPassword, (id)kSecAttrService: @(service), (id)kSecAttrAccount: @"vault-files",
        (id)kSecReturnData: @YES, (id)kSecUseAuthenticationContext: check }, &out);
    *code = (int)s;
    if (s != errSecSuccess) { *what = s == errSecItemNotFound ? 2 : s == errSecUserCanceled ? 1 : 3; return NULL; }
    NSString *text = [[NSString alloc] initWithData:(__bridge_transfer NSData *)out encoding:NSUTF8StringEncoding];
    if (!text) return NULL;
    *what = 0;
    return strdup(text.UTF8String);
}

/// The page is as high as the screen. By itself iOS takes the height of the clock and of the line at the bottom off it, and
/// leaves that much empty at the end; the page keeps clear of both on its own (env(safe-area-inset-*)).
void vf_cover(void *webview) {
    ((__bridge WKWebView *)webview).scrollView.contentInsetAdjustmentBehavior = UIScrollViewContentInsetAdjustmentNever;
}

/// The clock and the line at the bottom go while a photo or a video has the whole screen. tao's view controller has both.
void vf_bare(bool on) {
    dispatch_async(dispatch_get_main_queue(), ^{
        for (UIWindow *w in UIApplication.sharedApplication.windows) {
            UIViewController *c = w.rootViewController;
            for (NSString *key in @[ @"prefersStatusBarHidden", @"prefersHomeIndicatorAutoHidden" ]) {
                NSString *set = [NSString stringWithFormat:@"set%@%@:", [key substringToIndex:1].uppercaseString, [key substringFromIndex:1]];
                if ([c respondsToSelector:NSSelectorFromString(set)]) [c setValue:@(on) forKey:key];
            }
        }
    });
}
