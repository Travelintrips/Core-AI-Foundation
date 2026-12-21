/* Linux x86_64, root-custodian-only, one-attempt launcher for reviewed DEV JOB08.
 * Build with -std=c17 -O2 -Wall -Wextra -Werror -lcrypto.
 * Fixed paths: no shell, no caller argv/env, no global kernel settings changes.
 * The independently reviewed release/runtime tree and its dependencies must be
 * immutable to all unprivileged identities; this file additionally pins Node
 * binary and entrypoint bytes. A trusted host root is an explicit trust boundary.
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <linux/audit.h>
#include <linux/capability.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <linux/sched.h>
#include <openssl/evp.h>
#include <pwd.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <unistd.h>

#if !defined(__linux__) || !defined(__x86_64__) || !defined(__NR_close_range)
#error "Linux x86_64 with close_range headers required"
#endif
#define ROOTCONF "/etc/job08-dev-supervisor/"
#define CONTROL "/var/lib/job08-dev-supervisor/control/"
#define EVIDENCE "/var/lib/job08-dev-supervisor/receipts"
#define RELEASE "/opt/job08-dev-supervisor/release"
#define SCRIPT RELEASE "/scripts/dev/job08-live-supervisor.mjs"
#define NODE "/opt/job08-dev-supervisor/runtime/bin/node"
#define PRELOAD "/opt/job08-dev-supervisor/custody/libjob08-nondump.so"
#define USER "job08-dev-supervisor"

static _Noreturn void hold(const char *reason) {
    (void) dprintf(STDOUT_FILENO,"{\"status\":\"HOLD_NO_RETRY\",\"reason\":\"CUSTODY_%s\"}\n",reason);
    _exit(1);
}
#define NEED(c, s) do { if (!(c)) hold(s); } while (0)
static bool protected_dir(struct stat s) {
    return S_ISDIR(s.st_mode) && s.st_uid == 0 && (s.st_mode & 0022) == 0;
}
/* Only absolute static paths. openat each ancestor, reject symlinks and
 * non-root-owned or group/world-writable ancestors (including the root). */
static int root_path(const char *path, int flags) {
    NEED(path[0]=='/' && strlen(path)<512,"PATH");
    char copy[512]; strcpy(copy,path+1);
    int fd=open("/",O_RDONLY|O_DIRECTORY|O_CLOEXEC);
    struct stat s; NEED(fd>=0 && fstat(fd,&s)==0 && protected_dir(s),"ROOT_DIR");
    char *save=NULL,*p=strtok_r(copy,"/",&save);
    while(p) {
        char *next=strtok_r(NULL,"/",&save);
        NEED(strcmp(p,".") && strcmp(p,".."),"PATH");
        int n=openat(fd,p,O_NOFOLLOW|O_CLOEXEC|(next?(O_RDONLY|O_DIRECTORY):flags));
        NEED(n>=0,"OPEN"); close(fd); fd=n;
        NEED(fstat(fd,&s)==0,"STAT");
        if(next) NEED(protected_dir(s),"ANCESTOR");
        p=next;
    }
    return fd;
}
static int root_file(const char *path, bool secret) {
    int fd=root_path(path,O_RDONLY); struct stat s;
    NEED(fstat(fd,&s)==0 && S_ISREG(s.st_mode) && s.st_uid==0 && s.st_nlink==1 &&
         (s.st_mode&(secret?0077:0022))==0 && !(s.st_mode&(S_ISUID|S_ISGID)),"FILE_SCOPE");
    return fd;
}
static char *read_bounded(int fd, size_t max) {
    struct stat s; NEED(fstat(fd,&s)==0 && s.st_size>0 && (uintmax_t)s.st_size<=max,"FILE_SIZE");
    size_t len=(size_t)s.st_size, off=0; char *b=calloc(len+1,1); NEED(b,"ALLOC");
    while(off<len) { ssize_t n=read(fd,b+off,len-off); NEED(n>0,"READ"); off+=(size_t)n; }
    char extra; NEED(read(fd,&extra,1)==0 && memchr(b,0,len)==NULL,"FILE_CHANGED");
    close(fd); return b;
}
static bool hexn(const char *s,size_t n) {
    if(strlen(s)!=n) return false;
    for(size_t i=0;i<n;i++) if(!((s[i]>='0'&&s[i]<='9')||(s[i]>='a'&&s[i]<='f'))) return false;
    return true;
}
static bool uuid(const char *s) {
    if(strlen(s)!=36 || strchr("12345678",s[14])==NULL || strchr("89ab",s[19])==NULL) return false;
    for(size_t i=0;i<36;i++) {
        bool dash=(i==8||i==13||i==18||i==23);
        if(dash ? s[i]!='-' : !((s[i]>='0'&&s[i]<='9')||(s[i]>='a'&&s[i]<='f'))) return false;
    }
    return true;
}
static bool hub_id(const char *s) {
    if(!*s || strlen(s)>16 || s[0]=='0') return false;
    for(const char *p=s;*p;p++) if(*p<'0'||*p>'9') return false;
    errno=0; unsigned long long n=strtoull(s,NULL,10);
    return errno==0 && n>195 && n<=9007199254740991ULL;
}
static const char *keys[]={
    "JOB08_JOB_ID","JOB08_HUB_TASK_ID","JOB08_CORE_TASK_ID","JOB08_CORE_COMMAND_ID",
    "JOB08_CORE_RELEASE_SHA","JOB08_HUB_RELEASE_SHA","JOB08_SUPERVISOR_SOURCE_SHA256",
    "JOB08_WORKER_CA_SHA256","JOB08_SUPERVISOR_PUBKEY_SHA256","NODE_BINARY_SHA256","NONDUMP_PRELOAD_SHA256"
};
#define NK (sizeof(keys)/sizeof(keys[0]))
static bool manifest_parse(char *b,char **values) {
    size_t count=0; char *save=NULL,*line=strtok_r(b,"\n",&save);
    while(line) {
        char *eq=strchr(line,'='); if(!eq || eq==line || !eq[1]) return false;
        *eq=0; size_t i;
        for(i=0;i<NK;i++) if(!strcmp(line,keys[i])) break;
        if(i==NK || values[i]!=NULL) return false;
        values[i]=eq+1; count++; line=strtok_r(NULL,"\n",&save);
    }
    if(count!=NK) return false;
    for(size_t i=0;i<NK;i++) {
        bool ok= i==1 ? hub_id(values[i]) : i<=3 ? uuid(values[i]) : hexn(values[i],i<=5?40:64);
        if(!ok) return false;
    }
    return strcmp(values[0],values[2])&&strcmp(values[0],values[3])&&strcmp(values[2],values[3]);
}
static bool pinned(int fd,const char *expect) {
    EVP_MD_CTX *ctx=EVP_MD_CTX_new(); unsigned char buf[8192],out[32]; unsigned int n=0;
    bool ok=ctx && EVP_DigestInit_ex(ctx,EVP_sha256(),NULL)==1; ssize_t r=0;
    if(ok) while((r=read(fd,buf,sizeof(buf)))>0) if(EVP_DigestUpdate(ctx,buf,(size_t)r)!=1){ok=false;break;}
    if(ok) ok=r==0 && EVP_DigestFinal_ex(ctx,out,&n)==1 && n==32;
    EVP_MD_CTX_free(ctx); close(fd);
    if(!ok) return false;
    char got[65]; for(size_t i=0;i<32;i++) snprintf(got+2*i,3,"%02x",out[i]);
    return strcmp(got,expect)==0;
}
/* The inherited filter denies direct inspection of other processes and
 * Yama exceptions; x32 alternate syscall ABI denied. Yama scope >=1 remains
 * an independent requirement for /proc/<parent>/mem (attach check).
 * clone3 ENOSYS intentionally permits glibc fallback to filtered clone.
 */
#define DENY(n) BPF_JUMP(BPF_JMP|BPF_JEQ|BPF_K,n,0,1), BPF_STMT(BPF_RET|BPF_K,SECCOMP_RET_ERRNO|EPERM)
static int install_filter(void) {
    struct sock_filter f[]={
        BPF_STMT(BPF_LD|BPF_W|BPF_ABS,offsetof(struct seccomp_data,arch)),
        BPF_JUMP(BPF_JMP|BPF_JEQ|BPF_K,AUDIT_ARCH_X86_64,1,0),
        BPF_STMT(BPF_RET|BPF_K,SECCOMP_RET_KILL_PROCESS),
        BPF_STMT(BPF_LD|BPF_W|BPF_ABS,offsetof(struct seccomp_data,nr)),
        BPF_JUMP(BPF_JMP|BPF_JGE|BPF_K,0x40000000U,0,1),BPF_STMT(BPF_RET|BPF_K,SECCOMP_RET_ERRNO|ENOSYS),
        DENY(__NR_ptrace),DENY(__NR_process_vm_readv),DENY(__NR_process_vm_writev),DENY(__NR_pidfd_getfd),DENY(__NR_kcmp),
        DENY(__NR_unshare),DENY(__NR_setns),DENY(__NR_bpf),
        BPF_JUMP(BPF_JMP|BPF_JEQ|BPF_K,__NR_clone3,0,1),BPF_STMT(BPF_RET|BPF_K,SECCOMP_RET_ERRNO|ENOSYS),
        BPF_JUMP(BPF_JMP|BPF_JEQ|BPF_K,__NR_clone,0,3),
        BPF_STMT(BPF_LD|BPF_W|BPF_ABS,offsetof(struct seccomp_data,args[0])),
        BPF_JUMP(BPF_JMP|BPF_JSET|BPF_K,CLONE_NEWUSER,0,1),BPF_STMT(BPF_RET|BPF_K,SECCOMP_RET_ERRNO|EPERM),
        BPF_STMT(BPF_LD|BPF_W|BPF_ABS,offsetof(struct seccomp_data,nr)),
        BPF_JUMP(BPF_JMP|BPF_JEQ|BPF_K,__NR_prctl,0,7),
        BPF_STMT(BPF_LD|BPF_W|BPF_ABS,offsetof(struct seccomp_data,args[0])),
        BPF_JUMP(BPF_JMP|BPF_JEQ|BPF_K,PR_SET_PTRACER,0,1),BPF_STMT(BPF_RET|BPF_K,SECCOMP_RET_ERRNO|EPERM),
        BPF_JUMP(BPF_JMP|BPF_JEQ|BPF_K,PR_SET_DUMPABLE,0,3),
        BPF_STMT(BPF_LD|BPF_W|BPF_ABS,offsetof(struct seccomp_data,args[1])),
        BPF_JUMP(BPF_JMP|BPF_JEQ|BPF_K,0,1,0),BPF_STMT(BPF_RET|BPF_K,SECCOMP_RET_ERRNO|EPERM),
        BPF_STMT(BPF_RET|BPF_K,SECCOMP_RET_ALLOW)
    };
    struct sock_fprog p={.len=(unsigned short)(sizeof(f)/sizeof(f[0])),.filter=f};
    if(prctl(PR_SET_NO_NEW_PRIVS,1,0,0,0)) return -1;
    return prctl(PR_SET_SECCOMP,SECCOMP_MODE_FILTER,&p);
}
static bool filter_probe(void) {
    errno=0; if(syscall(__NR_ptrace,0,0,0,0)!=-1 || errno!=EPERM) return false;
    errno=0; if(syscall(__NR_process_vm_readv,getpid(),0,0,0,0,0)!=-1 || errno!=EPERM) return false;
    errno=0; if(prctl(PR_SET_PTRACER,0,0,0,0)!=-1 || errno!=EPERM) return false;
    errno=0; if(prctl(PR_SET_DUMPABLE,1,0,0,0)!=-1 || errno!=EPERM) return false;
    if(prctl(PR_SET_DUMPABLE,0,0,0,0)!=0||prctl(PR_GET_DUMPABLE,0,0,0,0)!=0) return false;
    return true;
}
static bool yama_ok(void) {
    int fd=open("/proc/sys/kernel/yama/ptrace_scope",O_RDONLY|O_NOFOLLOW|O_CLOEXEC);
    char b[4]={0}; if(fd<0) return false;
    ssize_t n=read(fd,b,sizeof(b)); close(fd);
    return n==2&&(b[0]=='1'||b[0]=='2'||b[0]=='3')&&b[1]=='\n';
}
static void drop_all_caps(void) {
    NEED(prctl(PR_CAP_AMBIENT,PR_CAP_AMBIENT_CLEAR_ALL,0,0,0)==0,"AMBIENT");
    for(int i=0;i<=CAP_LAST_CAP;i++) NEED(prctl(PR_CAPBSET_DROP,i,0,0,0)==0,"CAP_BOUNDS");
}
static void confirm_no_caps(void) {
    struct __user_cap_header_struct h={.version=_LINUX_CAPABILITY_VERSION_3,.pid=0};
    struct __user_cap_data_struct d[2]={{0}};
    NEED(syscall(__NR_capget,&h,d)==0&&!d[0].effective&&!d[0].permitted&&!d[0].inheritable&&!d[1].effective&&!d[1].permitted&&!d[1].inheritable,"CAPS_REMAIN");
    for(int i=0;i<=CAP_LAST_CAP;i++) NEED(prctl(PR_CAPBSET_READ,i,0,0,0)==0,"CAP_BOUNDS_REMAIN");
}
int main(int argc,char **argv) {
    (void)argv;
    NEED(argc==1 && getuid()==0 && geteuid()==0,"ROOT_CUSTODY_REQUIRED");
    umask(077);
    NEED(clearenv()==0 && yama_ok(),"ENV_OR_YAMA");
    /* Hard core limit plus pinned native constructor controls per-process
     * dumpability before any secret is consumed, including pipe-handler hosts. */
    struct rlimit no_core={0,0};
    NEED(setrlimit(RLIMIT_CORE,&no_core)==0,"CORE_LIMIT");
    struct passwd *p=getpwnam(USER);
    NEED(p&&p->pw_uid>0&&p->pw_gid>0&&(!strcmp(p->pw_shell,"/usr/sbin/nologin")||!strcmp(p->pw_shell,"/sbin/nologin")),"WORKER_ACCOUNT");
    uid_t uid=p->pw_uid; gid_t gid=p->pw_gid;
    int efd=root_path(EVIDENCE,O_RDONLY|O_DIRECTORY); struct stat es;
    NEED(fstat(efd,&es)==0&&S_ISDIR(es.st_mode)&&es.st_uid==uid&&es.st_gid==gid&&(es.st_mode&0777)==0700,"RECEIPTS_DIR");
    close(efd);
    char *m=read_bounded(root_file(ROOTCONF "manifest",true),4096),*v[NK]={0};
    NEED(manifest_parse(m,v),"MANIFEST");
    NEED(pinned(root_file(SCRIPT,false),v[6])&&pinned(root_file(NODE,false),v[9])&&pinned(root_file(ROOTCONF "dev-ca.pem",false),v[7])&&pinned(root_file(PRELOAD,false),v[10]),"HASH_MISMATCH");
    int signer=root_file(ROOTCONF "signer.pem",true); struct stat ks;
    NEED(fstat(signer,&ks)==0&&ks.st_size>0&&ks.st_size<=16384,"SIGNER_SIZE");
    int dsn=root_file(ROOTCONF "worker-dsn",true); struct stat ds;
    NEED(fstat(dsn,&ds)==0&&ds.st_size>0&&ds.st_size<=4096,"DSN_SIZE");
    /* No secret is read into launcher memory, environment or argv. Both
     * descriptors are root-only regular files, read by Node after constructor. */
    static const char *fixed[][2]={
        {"PATH","/usr/bin:/bin"},{"LANG","C.UTF-8"},{"LC_ALL","C.UTF-8"},{"TZ","UTC"},
        {"APP_ENV","development"},{"NODE_ENV","development"},{"JOB08_LIVE_SUPERVISOR_ENABLED","true"},
        {"AI_DISPATCHER_ENABLED","false"},{"AI_DEV_SAFE_WORKERS_ENABLED","false"},{"AI_PRODUCTION_WORKERS_ALLOWED","false"},
        {"B00106_REVIEWER_ISSUANCE_ENABLED","false"},{"JOB08_SUPERVISOR_SIGNER_FD","3"},{"JOB08_SUPERVISOR_DSN_FD","4"},{"LD_PRELOAD",PRELOAD}
    };
    for(size_t i=0;i<sizeof(fixed)/sizeof(fixed[0]);i++) NEED(setenv(fixed[i][0],fixed[i][1],1)==0,"ENV");
    for(size_t i=0;i<NK-2;i++) NEED(setenv(keys[i],v[i],1)==0,"ENV");
    /* Root-only singleton marker is fsync'ed BEFORE the first possible worker
     * execution. Any uncertain startup is HOLD. Never delete/reuse marker. */
    int cfd=root_path(CONTROL,O_RDONLY|O_DIRECTORY);struct stat cs;
    NEED(fstat(cfd,&cs)==0&&protected_dir(cs)&&(cs.st_mode&0777)==0700,"CONTROL_DIR");
    int mark=openat(cfd,"one-launch",O_CREAT|O_EXCL|O_NOFOLLOW|O_WRONLY|O_CLOEXEC,0600);
    NEED(mark>=0,"ONE_LAUNCH_CONSUMED");
    NEED(dprintf(mark,"%s\n%s\n%s\n",v[0],v[4],v[5])>0&&fsync(mark)==0&&close(mark)==0&&fsync(cfd)==0,"MARK_DURABLE");close(cfd);
    NEED(chdir(RELEASE)==0,"RELEASE_DIR");
    int sk=fcntl(signer,F_DUPFD_CLOEXEC,5),db=fcntl(dsn,F_DUPFD_CLOEXEC,5);
    NEED(sk>=5&&db>=5&&dup2(sk,3)==3&&dup2(db,4)==4,"SECRET_FD");
    NEED(fcntl(3,F_SETFD,0)==0&&fcntl(4,F_SETFD,0)==0&&syscall(__NR_close_range,5U,~0U,0U)==0,"FD_ISOLATION");
    drop_all_caps();
    NEED(setgroups(0,NULL)==0&&setresgid(gid,gid,gid)==0&&setresuid(uid,uid,uid)==0&&getuid()==uid&&geteuid()==uid&&getgid()==gid&&getegid()==gid&&getgroups(0,NULL)==0,"PRIVILEGE_DROP");
    confirm_no_caps();
    NEED(install_filter()==0&&filter_probe()&&yama_ok(),"PER_PROCESS_ISOLATION");
    char *args[]={NODE,SCRIPT,NULL}; execv(NODE,args); hold("EXEC");
}
