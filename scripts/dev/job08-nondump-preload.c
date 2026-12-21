/* Independently pinned native preload, Linux only. No external input, no IO,
 * no secrets. Build -fPIC -shared -Wl,-z,relro,-z,now. exec resets dumpability,
 * so each trusted Node exec receives this root-owned preload. Constructor fails
 * before Node code can consume secret descriptors/IPC if not exactly 0. */
#define _GNU_SOURCE
#include <sys/prctl.h>
#include <unistd.h>
__attribute__((constructor))
static void job08_nondump(void) {
    if(prctl(PR_SET_DUMPABLE,0,0,0,0)!=0 ||
       prctl(PR_GET_DUMPABLE,0,0,0,0)!=0) _exit(126);
}
