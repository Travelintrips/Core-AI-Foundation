/* Compile and run only this local synthetic test harness; no actual root
 * launch, no config path, no signer, no database, no job. */
#define main job08_unreachable_production_main
#include "job08-custody-launcher.c"
#undef main
#include <sys/wait.h>
int main(void) {
    char manifest[]=
      "JOB08_JOB_ID=12345678-1234-4234-9234-000000000001\nJOB08_HUB_TASK_ID=196\n"
      "JOB08_CORE_TASK_ID=12345678-1234-4234-9234-000000000002\nJOB08_CORE_COMMAND_ID=12345678-1234-4234-9234-000000000003\n"
      "JOB08_CORE_RELEASE_SHA=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nJOB08_HUB_RELEASE_SHA=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n"
      "JOB08_SUPERVISOR_SOURCE_SHA256=cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc\n"
      "JOB08_WORKER_CA_SHA256=dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd\n"
      "JOB08_SUPERVISOR_PUBKEY_SHA256=eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee\n"
      "NODE_BINARY_SHA256=ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff\n"
      "NONDUMP_PRELOAD_SHA256=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n";
    char *v[NK]={0};
    if(!manifest_parse(manifest,v)||hub_id("195")||hub_id("9007199254740992")||hub_id("0196")||hub_id("196evil")) return 1;
    printf("PASS exact manifest and task boundary\n");
    char malformed[]="JOB08_JOB_ID=12345678-1234-4234-9234-000000000001\nJOB08_JOB_ID=12345678-1234-4234-9234-000000000002\n";
    char *bad[NK]={0}; if(manifest_parse(malformed,bad)) return 2;
    printf("PASS duplicate/incomplete manifest denial\n"); fflush(stdout);
    pid_t c=fork(); if(c<0) return 3;
    if(c==0) {
        if(install_filter()!=0||!filter_probe()) _exit(4);
        pid_t d=fork(); if(d<0) _exit(5);
        if(d==0) _exit(filter_probe()?0:6);
        int s; if(waitpid(d,&s,0)!=d||!WIFEXITED(s)||WEXITSTATUS(s)!=0) _exit(7);
        _exit(0);
    }
    int s; if(waitpid(c,&s,0)!=c||!WIFEXITED(s)||WEXITSTATUS(s)!=0) return 8;
    puts("PASS per-process filter and inherited child denial (synthetic local process only)");
    return 0;
}
