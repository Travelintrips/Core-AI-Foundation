/* Synthetic exec/preload proof only. Run via independently compiled preload;
 * no secret, no job, no remote or DB. */
#include <sys/prctl.h>
#include <stdio.h>
int main(void){
    if(prctl(PR_GET_DUMPABLE,0,0,0,0)!=0)return 1;
    puts("PASS native preload constructor made exec process non-dumpable");
    return 0;
}
