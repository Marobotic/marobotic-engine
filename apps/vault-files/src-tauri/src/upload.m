#import <Foundation/Foundation.h>
#import <UIKit/UIKit.h>
#import <objc/runtime.h>
#import <ifaddrs.h>
#import <net/if.h>

static NSString *const Identifier = @"dev.marobotic.vaultfiles.sealed-uploads";
static void (^BackgroundCompletion)(void);
static void handleEvents(id self, SEL cmd, UIApplication *app, NSString *identifier, void (^completion)(void)) {
    if ([identifier isEqualToString:Identifier]) BackgroundCompletion = [completion copy];
    else completion();
}

@interface VFUploadQueue : NSObject <NSURLSessionTaskDelegate, NSURLSessionDelegate>
@property NSURL *folder;
@property NSURLSession *session;
@property BOOL scanning;
@property BOOL rescan;
@property NSMutableDictionary<NSString *, NSDate *> *retry;
- (void)wake;
@end

@implementation VFUploadQueue
- (NSDictionary *)config {
    NSData *data = [NSData dataWithContentsOfURL:[self.folder URLByAppendingPathComponent:@"config.json"]];
    return data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL] : @{};
}

- (BOOL)held:(NSString *)id { return [NSFileManager.defaultManager fileExistsAtPath:[self.folder URLByAppendingPathComponent:[id stringByAppendingPathExtension:@"hold"]].path]; }
- (NSURL *)upFor:(NSString *)id { return [self.folder URLByAppendingPathComponent:[id stringByAppendingPathExtension:@"up"] isDirectory:YES]; }

/// The parts of a file that the server doesn't have yet, first one first.
- (NSArray<NSString *> *)partsIn:(NSURL *)up {
    NSMutableArray *parts = [NSMutableArray new];
    for (NSString *name in [NSFileManager.defaultManager contentsOfDirectoryAtPath:up.path error:NULL])
        if (![name isEqualToString:@"head.json"]) [parts addObject:name];
    [parts sortUsingComparator:^NSComparisonResult(NSString *a, NSString *b) { return [@(a.longLongValue) compare:@(b.longLongValue)]; }];
    return parts;
}

/// Nothing left to do for this file here: the app reads the status and takes it from there.
- (void)end:(NSString *)id status:(NSInteger)status {
    NSURL *result = [self.folder URLByAppendingPathComponent:[id stringByAppendingPathExtension:@"status"]];
    if ([[NSString stringWithFormat:@"%ld", (long)status] writeToURL:result atomically:YES encoding:NSUTF8StringEncoding error:NULL])
        [NSFileManager.defaultManager removeItemAtURL:[self upFor:id] error:NULL];
}

- (void)wake {
    if (!self.session) {
        NSURLSessionConfiguration *c = [NSURLSessionConfiguration backgroundSessionConfigurationWithIdentifier:Identifier];
        c.discretionary = NO;
        c.sessionSendsLaunchEvents = YES;
        c.timeoutIntervalForRequest = 600;   // the server reads slowly when there is an upload limit
        c.timeoutIntervalForResource = 7 * 24 * 3600;
        c.HTTPMaximumConnectionsPerHost = 1;
        self.session = [NSURLSession sessionWithConfiguration:c delegate:self delegateQueue:NSOperationQueue.mainQueue];
        self.retry = [NSMutableDictionary new];
    }
    if (self.scanning) { self.rescan = YES; return; }
    self.scanning = YES;
    [self.session getAllTasksWithCompletionHandler:^(NSArray<NSURLSessionTask *> *tasks) {
        dispatch_async(dispatch_get_main_queue(), ^{
            NSDictionary *config = [self config];
            NSString *token = config[@"session"];
            BOOL paused = !token.length || [config[@"paused"] boolValue];
            NSString *rev = [config[@"rev"] stringValue];
            NSMutableSet *active = [NSMutableSet new];
            NSFileManager *fm = NSFileManager.defaultManager;
            for (NSURLSessionTask *task in tasks) {
                NSArray<NSString *> *at = [task.taskDescription componentsSeparatedByString:@":"];
                if (at.count != 3) { [task cancel]; continue; }
                NSURL *body = [[self upFor:at[0]] URLByAppendingPathComponent:at[1]];
                if (paused || [self held:at[0]] || ![at[2] isEqualToString:rev] || ![fm fileExistsAtPath:body.path]) [task cancel];
                else [active addObject:[NSString stringWithFormat:@"%@:%@", at[0], at[1]]];
            }
            NSArray<NSURL *> *ups = paused ? @[] : [fm contentsOfDirectoryAtURL:self.folder includingPropertiesForKeys:nil options:0 error:NULL];
            for (NSURL *up in ups) {
                if (![up.pathExtension isEqualToString:@"up"]) continue;
                NSString *id = up.URLByDeletingPathExtension.lastPathComponent;
                if ([self held:id]) continue;
                NSData *data = [NSData dataWithContentsOfURL:[up URLByAppendingPathComponent:@"head.json"]];
                NSDictionary *head = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL] : nil;
                NSArray<NSString *> *parts = [self partsIn:up];
                if (!head || !parts.count) { [self end:id status:200]; continue; }   // the app checks with the server
                for (NSString *at in parts) {
                    NSString *key = [NSString stringWithFormat:@"%@:%@", id, at];
                    if ([active containsObject:key] || [self.retry[key] timeIntervalSinceNow] > 0) continue;
                    NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:[NSURL URLWithString:[NSString stringWithFormat:@"%@/api/files/%@/data", VF_BASE, id]]];
                    request.HTTPMethod = @"PUT";
                    [request setValue:@"application/octet-stream" forHTTPHeaderField:@"Content-Type"];
                    [request setValue:[@"Bearer " stringByAppendingString:token] forHTTPHeaderField:@"Authorization"];
                    [request setValue:[config[@"rate"] stringValue] forHTTPHeaderField:@"X-VF-Rate"];
                    [request setValue:head[@"size"] forHTTPHeaderField:@"X-VF-Size"];
                    [request setValue:head[@"meta"] forHTTPHeaderField:@"X-VF-Meta"];
                    [request setValue:at forHTTPHeaderField:@"X-At"];
                    NSURLSessionUploadTask *task = [self.session uploadTaskWithRequest:request fromFile:[up URLByAppendingPathComponent:at]];
                    task.taskDescription = [NSString stringWithFormat:@"%@:%@", key, rev];
                    [task resume];
                }
            }
            self.scanning = NO;
            if (self.rescan) { self.rescan = NO; [self wake]; }
        });
    }];
}

- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task willPerformHTTPRedirection:(NSHTTPURLResponse *)response newRequest:(NSURLRequest *)request completionHandler:(void (^)(NSURLRequest *))completion {
    completion(nil);
}
- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task didCompleteWithError:(NSError *)error {
    NSArray<NSString *> *at = [task.taskDescription componentsSeparatedByString:@":"];
    if (at.count != 3) return;
    NSURL *up = [self upFor:at[0]], *body = [up URLByAppendingPathComponent:at[1]];
    NSInteger status = [(NSHTTPURLResponse *)task.response statusCode];
    // A part the server has is done, whatever changed here since.
    if (!error && status == 200) {
        [NSFileManager.defaultManager removeItemAtURL:body error:NULL];
        if ([NSFileManager.defaultManager fileExistsAtPath:up.path] && ![self partsIn:up].count) [self end:at[0] status:200];
        return;
    }
    if (![at[2] isEqualToString:[[self config][@"rev"] stringValue]] || [self held:at[0]] || ![NSFileManager.defaultManager fileExistsAtPath:body.path]) { [self wake]; return; }
    if (error || status < 200 || status == 408 || status == 409 || status == 429 || (status >= 500 && status != 507)) {
        self.retry[[NSString stringWithFormat:@"%@:%@", at[0], at[1]]] = [NSDate dateWithTimeIntervalSinceNow:29];
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 30 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{ [self wake]; });
        return;
    }
    [self end:at[0] status:status];
    [self wake];   // its other parts stop
}
- (void)URLSessionDidFinishEventsForBackgroundURLSession:(NSURLSession *)session {
    if (BackgroundCompletion) { void (^done)(void) = BackgroundCompletion; BackgroundCompletion = nil; done(); }
}
@end

/// Mobile data has an address and Wi-Fi (en0) has none. While Wi-Fi is there the iPhone uses it, and mobile data keeps its address.
bool vf_on_mobile(void) {
    struct ifaddrs *all; bool wifi = false, mobile = false;
    if (getifaddrs(&all)) return false;
    for (struct ifaddrs *a = all; a; a = a->ifa_next) {
        if (!a->ifa_addr || (a->ifa_addr->sa_family != AF_INET && a->ifa_addr->sa_family != AF_INET6)) continue;
        if (!(a->ifa_flags & IFF_UP) || !(a->ifa_flags & IFF_RUNNING)) continue;
        if (!strcmp(a->ifa_name, "en0")) wifi = wifi || a->ifa_addr->sa_family == AF_INET || ((uint8_t *)a->ifa_addr)[8] != 0xfe;   // fe80: only among neighbours
        else if (!strncmp(a->ifa_name, "pdp_ip", 6)) mobile = mobile || a->ifa_addr->sa_family == AF_INET || ((uint8_t *)a->ifa_addr)[8] != 0xfe;
    }
    freeifaddrs(all);
    return mobile && !wifi;
}

void vf_upload_wake(const char *path) {
    NSString *directory = [NSString stringWithUTF8String:path];
    dispatch_async(dispatch_get_main_queue(), ^{
        static VFUploadQueue *queue;
        if (!queue) {
            Class delegate = [UIApplication.sharedApplication.delegate class];
            if (delegate) class_addMethod(delegate, @selector(application:handleEventsForBackgroundURLSession:completionHandler:), (IMP)handleEvents, "v@:@@@?");
            queue = [VFUploadQueue new];
            queue.folder = [NSURL fileURLWithPath:directory isDirectory:YES];
            [queue.folder setResourceValue:@YES forKey:NSURLIsExcludedFromBackupKey error:NULL];
            [NSFileManager.defaultManager setAttributes:@{NSFileProtectionKey: NSFileProtectionCompleteUntilFirstUserAuthentication}
                                            ofItemAtPath:directory error:NULL];
        }
        [queue wake];
    });
}
