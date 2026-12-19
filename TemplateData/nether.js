/* Decorative world-space voxels. Unity still owns the track and collisions. */
(function () {
    'use strict';
    var ROW = 10, STEP = 60, BACK = 2, R = Math.SQRT1_2;
    // Match the original city's ~2,000-unit Unity camera far plane.
    var HORIZON=2000, AHEAD=Math.ceil(HORIZON/STEP)+1, WING_GROUP_CELLS=8;
    var HALF=2040, NETHER_NEAR=135, OVER_NEAR=143, PORTAL_MIN_SCORE=10;
    var FLOOR = -25, SHELF = -10, OLD_CEILING = 47;
    // Raise the sealed ceiling relative to the floor, preserving the depth of its hanging rock.
    var CEILING = FLOOR + (OLD_CEILING - FLOOR) * 1.5, ROOF = CEILING - 18;
    var cache = Object.create(null), resource = null, chunks = 0, draws = 0, last = null;
    var submitted = 0, batches = 0, uploadedVertices = 0;
    var anchors = new Map(), observed = new Set(), profile = [];
    var courseVP = new Float32Array(16), courseCameraRank = 0;
    var WASTES=0, CRIMSON=1, WARPED=2, BASALT=3, SOUL=4;
    var names = ['Nether Wastes', 'Crimson Forest', 'Warped Forest', 'Basalt Deltas', 'Soul Sand Valley'];
    var LAVA=5, GLOW=6, STEM=7, CRIMSON_CAP=8, WARPED_CAP=9, SOUL_FIRE=10, BONE=11, QUARTZ=12;
    var WARPED_STEM=13, BASALT_COLUMN=14, OBSIDIAN=15, PORTAL=16, RUBBLE=17;
    var GRASS=18, DIRT=19, LOG=20, LEAVES=21, WATER=22, CLOUD=23, FLOWER=24;
    var SAND=25, SANDSTONE=26, CACTUS=27, SNOW=28, ICE=29, SPRUCE=30, JUNGLE_LEAF=31, TERRACOTTA=32, RED_SAND=33;
    var PLAINS=0, FOREST=1, DESERT=2, TAIGA=3, JUNGLE=4, BADLANDS=5;
    var overNames=['Plains','Forest','Desert','Snowy Taiga','Jungle','Badlands'];
    var portals=[], candidates=[], tunnels=[], nextPortalAt=80, previousBall=null, portalSide=1;
    var PORTAL_INTERVAL=320, PORTAL_W=6.4, PORTAL_H=9, PORTAL_SIDE=8.4, PORTAL_DROP=4.4;
    var PORTAL_COS=.55, PORTAL_SIN=-Math.sqrt(1-PORTAL_COS*PORTAL_COS);
    // Original surface art. Work in the face plane, stamp broad shapes onto a pixel
    // grid, and let the voxel silhouettes and face lighting do most of the work.
    // The alpha tag lets the Nether post-process keep the terrain's own colors.
    var VS = 'attribute vec3 aPos; attribute vec3 aFace; uniform mat4 uVP; varying vec3 vPos; varying vec3 vFace; void main(){vPos=aPos;vFace=aFace;gl_Position=uVP*vec4(aPos,1.);}';
    var FS = [
        'precision highp float; varying vec3 vPos; varying vec3 vFace; uniform float uTime;',
        'float hash(vec2 p){p=fract(p*vec2(.1031,.11369));p+=dot(p,p.yx+19.19);return fract((p.x+p.y)*p.x);}',
        'float stamp(vec2 p,vec2 lo,vec2 hi){vec2 m=step(lo,p)*(1.-step(hi,p));return m.x*m.y;}',
        // Staggered ten-by-eight tiles, with an off-center chipped corner and a narrow shadow.
        'vec2 slab(vec2 px){float shift=5.*mod(floor(px.y/8.),2.);return vec2(px.x+shift,px.y);}',
        'void main(){',
        ' vec3 p=vec3(vPos.x,(vPos.y+vPos.z)*.70710678,(vPos.z-vPos.y)*.70710678);',
        ' vec2 uv=vFace.z<.5?p.zy:(vFace.z<1.5?p.xz:p.xy);',
        ' bool top=vFace.z>.5&&vFace.z<1.5;',
        ' vec2 px=floor(uv*2.+.002), til=slab(px), q=mod(til,vec2(10.,8.));',
        ' float patch=hash(floor(til/vec2(10.,8.))), grain=hash(floor(px/vec2(4.,3.)));',
        ' float chip=max(stamp(q,vec2(1.,2.),vec2(5.,4.)),stamp(q,vec2(3.,4.),vec2(8.,5.)));',
        ' float seam=max(stamp(q,vec2(5.,0.),vec2(10.,1.)),stamp(q,vec2(9.,1.),vec2(10.,3.)));',
        ' float mat=vFace.y, light=vFace.x, tag=1.; vec3 c;',
        // Five distinct ground paints, with large fields of base color and only occasional marks.
        ' if(mat<.5){',
        '   c=mix(vec3(.52,.185,.17),vec3(.61,.244,.214),step(.56,patch));',
        '   c+=vec3(.067,.028,.024)*chip*step(.48,patch)-vec3(.067,.035,.032)*seam*step(patch,.54);',
        ' } else if(mat<1.5){',
        '   c=mix(vec3(.45,.10,.19),vec3(.51,.126,.221),step(.50,patch));',
        '   c+=vec3(.073,.024,.030)*chip*step(.40,patch);',
        ' } else if(mat<2.5){',
        '   c=mix(vec3(.12,.37,.33),vec3(.153,.43,.36),step(.51,patch));',
        '   c+=vec3(.026,.069,.054)*chip*step(.40,patch);',
        ' } else if(mat<3.5){',
        '   c=mix(vec3(.255,.227,.27),vec3(.31,.273,.315),step(.53,patch));',
        '   c-=vec3(.060,.047,.050)*seam*step(.29,patch);',
        ' } else if(mat<4.5){',
        '   c=mix(vec3(.445,.292,.23),vec3(.50,.34,.264),step(.53,patch));',
        '   float print=stamp(q,vec2(2.,2.),vec2(4.,3.))+stamp(q,vec2(6.,4.),vec2(8.,5.));',
        '   c-=vec3(.063,.047,.038)*print*step(.33,patch);',
        ' } else if(mat<5.5){',
        // Slow-moving lava ribbons, broken into clean terraces instead of noisy gradients.
        '   vec2 a=floor(p.xz*1.6+.002)/1.6;',
        '   float wave=sin(a.x*.53+a.y*.28+uTime*.8)+.47*sin(a.y*.73-a.x*.17-uTime*.51);',
        '   c=vec3(.97,.36,.065);',
        '   c=mix(c,vec3(.86,.235,.058),step(wave,-.54));',
        '   c=mix(c,vec3(1.,.57,.11),step(.58,wave));',
        '   c=mix(c,vec3(1.,.77,.26),step(1.19,wave));',
        '   light=1.;tag=2.;',
        ' } else if(mat<6.5){',
        '   c=mix(vec3(.96,.57,.18),vec3(1.,.79,.35),step(.52,hash(px)));light=.98;tag=2.;',
        ' } else if(mat<7.5||(mat>12.5&&mat<13.5)){',
        // Stems get vertical stripes on the sides and a lighter cut end.
        '   float stripe=step(.52,hash(vec2(px.x,2.)));',
        '   if(mat<7.5) c=mix(vec3(.365,.158,.22),vec3(.49,.244,.295),stripe);',
        '   else c=mix(vec3(.13,.32,.33),vec3(.19,.43,.43),stripe);',
        '   if(top) c+=vec3(.09,.088,.074);',
        ' } else if(mat<9.5){',
        // The two canopy colors share a large, asymmetric growth motif.
        '   vec2 fleck=mod(px,vec2(7.,6.));',
        '   float pores=max(stamp(fleck,vec2(1.,1.),vec2(3.,2.)),stamp(fleck,vec2(4.,3.),vec2(5.,5.)));',
        '   if(mat<8.5) c=vec3(.76,.208,.253)+vec3(.095,.056,.043)*pores;',
        '   else c=vec3(.175,.61,.51)+vec3(.070,.106,.083)*pores;',
        ' } else if(mat<10.5){',
        '   float pulse=step(.58,fract(grain+floor(uTime*5.)*.19));',
        '   c=mix(vec3(.104,.645,.74),vec3(.41,.92,.93),pulse);light=.98;tag=2.;',
        ' } else if(mat<11.5){',
        '   c=mix(vec3(.69,.56,.43),vec3(.81,.71,.55),step(.38,hash(floor(px/vec2(3.,5.)))));',
        ' } else if(mat<12.5){',
        '   c=mix(vec3(.66,.48,.405),vec3(.87,.73,.62),step(.40,grain));',
        ' } else if(mat<14.5) {',
        '   float ridge=step(.53,hash(vec2(px.x,1.)));',
        '   if(top)c=mix(vec3(.355,.317,.37),vec3(.43,.39,.433),step(.5,patch));',
        '   else c=mix(vec3(.235,.212,.25),vec3(.35,.315,.36),ridge);',
        ' } else if(mat<15.5){',
        '   c=vec3(.12,.083,.17)+vec3(.13,.085,.16)*max(chip,.28*grain)-vec3(.047,.033,.064)*seam;',
        ' } else if(mat<16.5){',
        '   vec2 a=floor(p.xy*4.+.002); float wave=sin(a.x*.36+a.y*.29-uTime*2.8)+.6*sin(a.x*.18-a.y*.53+uTime*1.6);',
        '   c=mix(vec3(.34,.07,.67),vec3(.83,.36,1.),smoothstep(-.5,1.6,wave));',
        '   c+=vec3(.16,.11,.21)*step(.9,hash(a+floor(uTime*3.)));light=1.;tag=2.;',
        ' } else if(mat<17.5){',
        '   c=mix(vec3(.26,.146,.15),vec3(.42,.237,.22),.6*patch+.4*grain);',
        ' } else if(mat<19.5){',
        '   bool turf=mat<18.5 && (top || fract((p.y+.08)*.25)>.77);',
        '   c=turf?vec3(.30,.57,.15)+vec3(.13,.20,.062)*grain:vec3(.45,.29,.15)+vec3(.16,.10,.056)*patch;',
        ' } else if(mat<20.5){',
        '   c=vec3(.43,.28,.13)+vec3(.13,.09,.041)*hash(vec2(px.x,px.x));',
        ' } else if(mat<21.5){',
        '   c=vec3(.15,.43,.13)+vec3(.15,.23,.083)*patch;',
        ' } else if(mat<22.5){',
        '   c=mix(vec3(.14,.48,.78),vec3(.35,.72,.89),step(.52,sin(px.x*.13+px.y*.21+uTime)));',
        ' } else if(mat<23.5){',
        '   c=vec3(.93,.98,1.);',
        ' } else if(mat<24.5){',
        '   c=mix(vec3(1.,.72,.12),vec3(.91,.32,.29),step(.45,patch));',
        ' } else if(mat<25.5){',
        '   c=vec3(.88,.77,.52)+vec3(.09,.08,.07)*grain;',
        ' } else if(mat<26.5){',
        '   c=mix(vec3(.68,.54,.32),vec3(.87,.73,.45),.62*patch+.38*step(1.5,mod(px.y,8.)));',
        ' } else if(mat<27.5){',
        '   c=vec3(.22,.48,.15)+vec3(.21,.24,.10)*step(1.,mod(px.x,4.));',
        ' } else if(mat<28.5){',
        '   c=top||fract((p.y+.08)*.25)>.72?vec3(.88,.95,1.)+grain*.05:vec3(.43,.49,.48)+vec3(.14,.12,.10)*patch;',
        ' } else if(mat<29.5){',
        '   c=mix(vec3(.35,.64,.81),vec3(.70,.87,.96),.4*patch+.6*step(.83,fract((px.x+px.y)*.076)));',
        ' } else if(mat<30.5){',
        '   c=mix(vec3(.10,.29,.22),vec3(.22,.46,.37),patch);',
        ' } else if(mat<31.5){',
        '   c=mix(vec3(.18,.42,.082),vec3(.40,.65,.12),patch);',
        ' } else if(mat<32.5){',
        // Terrace tops often land exactly on an integer band boundary. Inverse
        // rotation and varying interpolation can put neighboring pixels on
        // opposite sides of it, making a single face flicker like z-fighting.
        '   c=mix(vec3(.53,.21,.12),vec3(.79,.41,.22),step(1.2,mod(floor(p.y+.01),5.)))+grain*.055;',
        ' } else {',
        '   c=vec3(.78,.37,.16)+vec3(.13,.096,.057)*grain;',
        ' }',
        ' gl_FragColor=vec4(c*light,tag/255.);',
        '}'
    ].join('\n');
    var faces = [[0,4,6,2,.76,0],[1,3,7,5,.83,0],[0,1,5,4,.58,1],[2,6,7,3,1,1],[0,2,3,1,.79,2],[4,5,7,6,.89,2]];
    var order = [0,1,2,0,2,3];
    function prism(a,x,y,z,w,h,d,kind,dx,dy,only) {
        dx=dx||0;dy=dy||0;
        var first=only===undefined?0:only, end=only===undefined?6:only+1;
        for(var f=first;f<end;f++) for(var j=0;j<4;j++) {
            var i=faces[f][j], tail=i&4, up=y+(i&2?h:0)+(tail?dy:0), s=z+(tail?d:0);
            // Rotate from track coordinates to world coordinates. All faces, including lava,
            // sit in the same 45-degree frame as the straight course without rotating gravity.
            a.push(x+(i&1?w:0)+(tail?dx:0),(up-s)*R,(up+s)*R,faces[f][4],kind,faces[f][5]);
        }
    }
    // Track draw origins come from Unity, not the ball, and still work with coins and ramps off.
    // Jump pieces can change the native course's elevation and sideways offset between laps.
    var laneOrigin={slope:5,tiltLeft:8.38,tiltRight:8.38,thin:0,thinNoJump:0,dogleg:0,jump:5,jumpGapMid:5,tunnelArc:5,tunnelArcLong:5,tunnelRoof:5};
    function observe(kind,m) {
        var ox=laneOrigin[kind];if(ox===undefined && kind!=='deathTunnel') return;
        if(ox===undefined) ox=5;
        var x=m[12]+m[0]*ox, y=m[13]+m[1]*ox, z=m[14]+m[2]*ox;
        var key=kind+':'+x.toFixed(2)+':'+y.toFixed(2)+':'+z.toFixed(2);
        if(observed.has(key)) return;
        observed.add(key);
        var along=(z-y)*R, up=(y+z)*R;
        if(SlopeMod.netherScene()) {
            var tunnelSpan={tunnelArc:56.6,tunnelArcLong:84.8,tunnelRoof:41,deathTunnel:42.5}[kind];
            if(tunnelSpan) tunnels.push([along-3,along+tunnelSpan+3,x,up]);
            if(kind==='slope') candidates.push([along+12,x,up]);
        }
        var row=Math.round(along*4), hint=[along,x,(y+z)*R,kind==='slope'?3:/^(tilt|thin|dogleg)/.test(kind)?2:1], old=anchors.get(row);
        if(!old || hint[3]>=old[3]) { anchors.set(row,hint); profile=[]; }
    }
    function observeCamera(kind, vp) {
        // Prefer the perspective projection that actually drew the ball or a lane
        // piece. A later speed/UI pass may upload a different projection this frame.
        var rank=kind==='ball'?2:laneOrigin[kind]!==undefined?1:0;
        if(rank && rank>=courseCameraRank && perspective(vp)) {
            courseVP.set(vp);courseCameraRank=rank;
        }
    }
    function perspective(vp) { return vp && Math.hypot(vp[3],vp[7],vp[11])>.01; }
    function at(z) {
        if(!profile.length) profile=Array.from(anchors.values()).sort(function(a,b){return a[0]-b[0];});
        if(!profile.length) return [5,2];
        var lo=0, hi=profile.length-1;
        while(hi-lo>1) {var mid=(lo+hi)>>1;if(profile[mid][0]<=z) lo=mid;else hi=mid;}
        var a=profile[lo], b=profile[hi], t=a===b?0:Math.max(0,Math.min(1,(z-a[0])/(b[0]-a[0])));
        // Quarter units give stable keys when a mesh is seen again, and adjacent rows share an endpoint.
        return [Math.round((a[1]+t*(b[1]-a[1]))*4)/4,Math.round((a[2]+t*(b[2]-a[2]))*4)/4];
    }
    function scramble(i){i=Math.imul(i^(i>>>16),0x45d9f3b);return (Math.imul(i^(i>>>16),0x45d9f3b)^(i>>>16))>>>0;}
    function noise(x,z,salt) {
        var ix=Math.floor(x), iz=Math.floor(z), u=x-ix, v=z-iz;
        u=u*u*(3-2*u);v=v*v*(3-2*v);
        var a=Math.imul(ix,73428767), b=Math.imul(iz,912931), c=Math.imul(ix+1,73428767), d=Math.imul(iz+1,912931);
        var n0=scramble(a^b^salt), n1=scramble(c^b^salt), n2=scramble(a^d^salt), n3=scramble(c^d^salt);
        return ((n0+(n1-n0)*u)*(1-v)+(n2+(n3-n2)*u)*v)/4294967296;
    }
    function regions(z,x,salt,count) {
        // Independent overlapping fields act like temperature/humidity noise:
        // whichever biome fits best wins. Warp both axes to break up borders.
        var u=x/104, v=z/104;
        var a=u+(noise(u*.7,v*.7,salt+11)-.5)*.92;
        var b=v+(noise(u*.7,v*.7,salt+17)-.5)*.92;
        var best=-1, biomeId=0;
        for(var i=0;i<count;i++) {
            var key=salt+Math.imul(i+1,104729);
            var n=noise(a,b,key)*.73+noise(a*2.27,b*2.27,key+71)*.27;
            if(n>best) {best=n;biomeId=i;}
        }
        return biomeId;
    }
    function biome(z,x) { return regions(z,x,28987,5); }
    function overBiome(z,x) { return regions(z,x,45291,6); }
    function overGround(kind) { return kind===DESERT?SAND:kind===TAIGA?SNOW:kind===BADLANDS?RED_SAND:GRASS; }
    function netherDecor(a,kind,xx,y,zz,w,rand) {
        if(kind===CRIMSON||kind===WARPED) {
            var trunk=9+Math.floor(rand()*11), cap=kind===CRIMSON?CRIMSON_CAP:WARPED_CAP;
            prism(a,xx,y,zz,2.2,trunk,2.3,kind===CRIMSON?STEM:WARPED_STEM);
            prism(a,xx-3,y+trunk-3,zz-2,8,4.6,6.7,cap);
            prism(a,xx-1.6,y+trunk+1.6,zz-1,5,1.8,4.9,cap);
            if(rand()>.62) prism(a,xx+2,y+trunk-4.25,zz+.45,1.4,1.5,1.6,GLOW);
            if(rand()>.45) prism(a,xx-5,y,zz+1,1.7,2,2.3,cap);
        } else if(kind===BASALT) {
            for(var col=0;col<4;col++) {
                var tall=9+Math.floor(rand()*11)*2;
                prism(a,xx+col*2.3,y,zz+(col%2)*2,2.25,tall,3.8,BASALT_COLUMN);
            }
        } else if(kind===SOUL) {
            if(rand()>.49) {
                prism(a,xx-1,y,zz,9,1.1,1.45,BONE);
                for(var rib=0;rib<3;rib++) {
                    var rx=xx+rib*3;
                    prism(a,rx,y,zz+1.45,1.2,3.4,1.2,BONE);
                    prism(a,rx,y+3.4,zz+.65,1.2,1.5,1.3,BONE);
                }
            }
            prism(a,xx+6,y,zz+3,1.45,2.1,1.22,SOUL_FIRE);
            prism(a,xx+6.3,y+2.1,zz+3.16,.72,.75,.85,SOUL_FIRE);
        } else {
            var crag=4+Math.floor(rand()*9)*2;
            prism(a,xx,y,zz,w,crag,4.8,WASTES);
            prism(a,xx+1,y+crag,zz+1,w-2,3.3,3,WASTES);
            if(rand()>.57) prism(a,xx+w-.1,y+crag-3,zz+1.4,1,2.3,1.9,QUARTZ);
        }
    }
    function mesa(a,x,y,z,h) {
        // Emit a single exterior shell. The cap replaces the center of the
        // terracotta top instead of placing another face directly on it.
        for(var f=0;f<6;f++) if(f!==2&&f!==3) prism(a,x,y,z,10,h,6.8,TERRACOTTA,0,0,f);
        var t=y+h;
        prism(a,x,t,z,2,0,6.8,TERRACOTTA,0,0,3);
        prism(a,x+8,t,z,2,0,6.8,TERRACOTTA,0,0,3);
        prism(a,x+2,t,z,6,0,1.2,TERRACOTTA,0,0,3);
        prism(a,x+2,t,z+5.2,6,0,1.6,TERRACOTTA,0,0,3);
        for(var g=0;g<6;g++) if(g!==2) prism(a,x+2,t,z+1.2,6,2.4,4,RED_SAND,0,0,g);
    }
    function overworldDecor(a,kind,bx,top,bz,j,rand,rowStart) {
        if(kind===DESERT) {
            if(j>0&&rand()<.42) {
                prism(a,bx-4,top,bz-1,11,3.2,6,SANDSTONE);
                prism(a,bx-2,top+3.2,bz,7,2.1,4,SAND);
            } else if(rand()<.57) {
                var ch=2.8+rand()*2.7;
                prism(a,bx,top,bz,1.35,ch,1.35,CACTUS);
                prism(a,bx-1.45,top+ch*.53,bz+.17,1.5,.74,1,CACTUS);
                prism(a,bx-1.45,top+ch*.53,bz+.17,.86,1.6,1,CACTUS);
            }
        } else if(kind===BADLANDS) {
            if(rand()<.76) {
                var mh=(j===0?2:5)+Math.floor(rand()*4)*2;
                // A base must end inside its own row; neighboring mesas can
                // otherwise overlap at exactly the same quantized elevation.
                mesa(a,bx-3,top,Math.min(bz,rowStart+4)-1,mh);
            }
        } else if(kind===TAIGA && rand()<.75) {
            var ph=6+Math.floor(rand()*5);
            prism(a,bx,top,bz,1.2,ph,1.2,LOG);
            for(var tier=0;tier<3;tier++) {
                var pw=5.6-tier*1.35;
                prism(a,bx+.6-pw/2,top+ph-3+tier*1.9,bz+.6-pw/2,pw,1.9,pw,SPRUCE);
            }
            prism(a,bx-.65,top+ph+2.7,bz-.65,2.5,.38,2.5,SNOW);
        } else if(rand()<(kind===PLAINS?.23:.84)) {
            if(kind===TAIGA) {rand();return;} // No broadleaf fallback; keep the near stream stable.
            var jungle=kind===JUNGLE,ht=(jungle?10:4.8)+Math.floor(rand()*(jungle?8:5)), leaf=jungle?JUNGLE_LEAF:LEAVES;
            prism(a,bx,top,bz,jungle?2:1.6,ht,1.6,LOG);
            prism(a,bx-2.2,top+ht-2.6,bz-2.2,jungle?8:6,3.3,6,leaf);
            prism(a,bx-1.2,top+ht+.7,bz-1.2,4.1,1.6,4.1,leaf);
            if(jungle) prism(a,bx+3.4,top+ht-5.2,bz+.7,.8,4.5,.8,JUNGLE_LEAF);
        } else if(kind===PLAINS||kind===FOREST) {
            for(var f=0;f<4;f++) prism(a,bx+f*.88,top,bz+(f%2)*1.25,.63,.65+rand()*.6,.63,FLOWER);
        }
    }
    function wings(k,path,over) {
        // Use the same footprint per placement as the near strip. The single
        // tile-center biome now owns both the visible terrain and its props.
        var z=k*STEP, rows=STEP/ROW, cell=over?26:24, inner=over?OVER_NEAR:NETHER_NEAR;
        var width=cell*WING_GROUP_CELLS, parts=[];
        var xMin=Infinity,xMax=-Infinity,yMin=Infinity,yMax=-Infinity;
        path.forEach(function(p){xMin=Math.min(xMin,p[0]);xMax=Math.max(xMax,p[0]);yMin=Math.min(yMin,p[1]);yMax=Math.max(yMax,p[1]);});
        for(var side=-1;side<=1;side+=2) for(var lo=inner;lo<HALF;lo+=width) {
            var a=[],hi=Math.min(lo+width,HALF);
            for(var row=0;row<rows;row++) {
                var dz=z+row*ROW,start=path[row],end=path[row+1];
                var cx=start[0], y=start[1], dx=end[0]-cx, dy=end[1]-y;
                for(var off=lo;off<hi;off+=cell) {
                    var w=Math.min(cell,hi-off), x=cx+(side<0?-off-w:off), mid=x+w/2+dx/2, zm=dz+ROW/2;
                    var kind=over?overBiome(zm,mid):biome(zm,mid), floor=y+(over?-23:FLOOR);
                    var lake=over&&(kind===PLAINS||kind===TAIGA)&&noise((x+w/2)/44,dz/49,59119)>.67;
                    var paint=over?(lake?(kind===TAIGA?ICE:WATER):overGround(kind)):kind;
                    prism(a,x,floor,dz,w,0,ROW,paint,dx,dy,3);
                    if(!over) prism(a,x,y+CEILING,dz,w,0,ROW,kind,dx,dy,2);
                    // The truncated perimeter cell still draws its terrain.
                    if(lake||w<16) continue;
                    var seed=scramble(Math.imul(k*rows+row,73428767)^Math.imul(off*side,912931)^(over?45291:28987));
                    var rand=function(){seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;};
                    if(!over&&rand()<.32) continue;
                    var zPos=dz+2.25+rand()*1.65, t=(zPos-dz)/ROW;
                    var xPos=x+dx*t+5+rand()*(w-17), base=floor+dy*t;
                    if(over) overworldDecor(a,kind,xPos,base,zPos,2,rand,dz);
                    else netherDecor(a,kind,xPos,base,zPos,4+rand()*4,rand);
                }
            }
            // A conservative terrain-space box, including prop overhang and height.
            parts.push({data:new Float32Array(a), bounds:[xMin+(side<0?-hi:lo)-2,yMin+FLOOR-2,z-2,
                xMax+(side<0?-lo:hi)+2,yMax+CEILING+2,z+STEP+2]});
        }
        return parts;
    }
    function build(k,path) {
        var a=[], z=k*STEP, seed=scramble(k+28987);
        function rand(){seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;}
        for(var row=0;row<STEP/ROW;row++) {
            var dz=z+row*ROW, start=path[row], end=path[row+1], cx=start[0], base=start[1];
            var dx=end[0]-cx, dy=end[1]-base, center=biome(dz+ROW/2,cx+dx/2);
            // The shelf stays under the lane and is decorative, not a collider.
            prism(a,cx-15,base+FLOOR-7,dz,30,7,ROW,center,dx,dy);
            prism(a,cx-14,base+SHELF-3,dz,28,3,ROW,center,dx,dy);
            prism(a,cx-13.75,base+FLOOR-.1,dz,27.5,SHELF-FLOOR-2.88,ROW,center,dx,dy);
            for(var dir=-1;dir<=1;dir+=2) {
                for(var j=0;j<5;j++) {
                    var off=15+j*24, kind=biome(dz+ROW/2,cx+dx/2+dir*(off+12));
                    var x=cx+(dir<0?-off-24:off), foot=base+FLOOR, y=foot+Math.floor(rand()*4)*2;
                    var lake=(kind===WASTES||kind===BASALT)&&noise((x+12)/34,dz/38,6909)>.57;
                    prism(a,x,foot-7,dz,24,7,ROW,kind,dx,dy,3);
                    if(lake) {
                        prism(a,x+.35,foot+.22,dz+.015,23.3,.19,ROW-.03,LAVA,dx,dy);
                        y=foot;
                    } else {
                        if(y>foot) prism(a,x,foot,dz,24,y-foot,ROW,kind,dx,dy);
                    }
                    if((j===0&&lake)||rand()<.32) continue;
                    var xx=x+3+rand()*9, zz=dz+rand()*3, w=4+rand()*4;
                    netherDecor(a,kind,xx,y,zz,w,rand);
                }
            }
            // Keep the raised sealed roof, without any walls joining it to the floor.
            for(var tile=-NETHER_NEAR;tile<NETHER_NEAR;tile+=27) {
                var roofRock=biome(dz+ROW/2,cx+dx/2+tile+13.5);
                prism(a,cx+tile,base+CEILING,dz,27,8,ROW,roofRock,dx,dy,2);
            }
            // Broken overhangs and hanging clusters sit under the backing.
            for(var band=-2;band<=2;band++) {
                if (rand()<.27) continue;
                var left=band*49-24.5, rock=biome(dz+ROW/2,cx+dx/2+left+24.5), ry=base+ROOF+Math.floor(rand()*5)*3;
                prism(a,cx+left,ry,dz,49,8,ROW,rock,dx,dy);
                if(rand()>.45) {
                    var hang=4+rand()*8, tip=cx+left+6+rand()*29;
                    prism(a,tip,ry-hang,dz+1,7,hang,5,rock);
                    if(rand()>.53) prism(a,tip+1.3,ry-hang-2,dz+2.25,3.7,2.1,2.7,GLOW);
                }
            }
        }
        return new Float32Array(a);
    }
    function growPortals(along,score) {
        // A visible straight section gives the player time to steer toward the rim.
        // Alternate the side without placing anything in the straight-through lane.
        candidates=candidates.filter(function(c){return c[0]>along+10;});
        tunnels=tunnels.filter(function(t){return t[1]>along-10;});
        portals=portals.filter(function(p){return p[0]>along-STEP*2;});
        if(!(score>=PORTAL_MIN_SCORE) || along+135<nextPortalAt) return;
        var chosen=null;
        for(var i=0;i<candidates.length;i++) {
            var c=candidates[i];
            if(c[0]<nextPortalAt || c[0]>along+135 || (chosen&&c[0]>=chosen[0])) continue;
            if(tunnels.some(function(t){return c[0]>=t[0]&&c[0]<=t[1]&&Math.abs(c[1]-t[2])<7&&Math.abs(c[2]-t[3])<8;})) continue;
            chosen=c;
        }
        if(chosen) {
            portals.push([chosen[0],chosen[1]+portalSide*PORTAL_SIDE,chosen[2]-PORTAL_DROP,portalSide]);
            portalSide=-portalSide;
            nextPortalAt=chosen[0]+PORTAL_INTERVAL;
        }
    }
    function portalModel(a,p) {
        var z=p[0], y=p[2], w=PORTAL_W, h=PORTAL_H, b=1.62, depth=1.56, cap=1.82, sill=1.16, x=-w/2;
        // A rock bench rises out of the scenery floor below and beside the road.
        // It carries the frame, but adds no collider or new surface to the course.
        var rock=biome(z,p[1]), bench=5.3;
        prism(a,p[1]-bench/2,y+PORTAL_DROP+FLOOR-1,z-4.1,bench,-PORTAL_DROP-FLOOR+.72,8.2,rock);
        // Cant the opening toward an approaching player. Its inner corner is
        // the easiest to reach, but even the frame stays outside the road.
        var frame=[];
        prism(frame,x,y,-.20,w,h,.40,PORTAL);
        for(var i=0;i<5;i++) {
            var dy=i*h/5;
            prism(frame,x-b-(i%2)*.16,y+dy,-depth/2,b+(i%2)*.16,h/5,depth,OBSIDIAN);
            prism(frame,x+w,y+dy,-depth/2,b+(i%3===0?.22:0),h/5,depth,OBSIDIAN);
        }
        // Grow the obsidian outward from the same 6.4 by 9 opening. The
        // sill's inside edge stays level with the opening and trigger.
        prism(frame,x-b,y+h,-depth/2,w+2*b,cap,depth,OBSIDIAN);
        prism(frame,x-b,y-sill,-depth/2,w+2*b,sill,depth,OBSIDIAN);
        prism(frame,x+w+.22,y+.01,.56,.57,.42,.62,RUBBLE);
        prism(frame,x+w+.3,y+h+cap-.08,-.39,.43,.29,.7,OBSIDIAN);
        for(var k=0;k<frame.length;k+=6) {
            var u=(frame[k+1]+frame[k+2])*R, dz=(frame[k+2]-frame[k+1])*R;
            var xx=p[1]+p[3]*(frame[k]*PORTAL_COS-dz*PORTAL_SIN);
            var zz=z+frame[k]*PORTAL_SIN+dz*PORTAL_COS;
            a.push(xx,(u-zz)*R,(u+zz)*R,frame[k+3],frame[k+4],frame[k+5]);
        }
    }
    function touchesPortal(pos) {
        if(!pos) {previousBall=null;return false;}
        var cur=[(pos[2]-pos[1])*R,pos[0],(pos[1]+pos[2])*R], prior=previousBall;
        previousBall=cur;
        if(!prior || Math.abs(cur[0]-prior[0])>48) prior=cur;
        return portals.some(function(p){
            // Sweep the sphere's center against the opening expanded by its radius;
            // checking every axis on the same time interval prevents tunnelling.
            function local(sample) {
                var x=(sample[1]-p[1])*p[3], z=sample[0]-p[0];
                return [x*PORTAL_COS+z*PORTAL_SIN,z*PORTAL_COS-x*PORTAL_SIN,sample[2]-p[2]];
            }
            var from=local(prior),to=local(cur),lo=0,hi=1;
            var half=PORTAL_W/2+.55, reach=.20+.55;
            var min=[-half,-reach,-.55],max=[half,reach,PORTAL_H+.55];
            for(var j=0;j<3;j++) {
                var delta=to[j]-from[j];
                if(Math.abs(delta)<.0001) {if(to[j]<min[j]||to[j]>max[j]) return false;continue;}
                var t1=(min[j]-from[j])/delta,t2=(max[j]-from[j])/delta;
                lo=Math.max(lo,Math.min(t1,t2));hi=Math.min(hi,Math.max(t1,t2));
                if(lo>hi) return false;
            }
            return true;
        });
    }
    function buildOverworld(k,path) {
        var a=[],z=k*STEP,seed=scramble(k+45291);
        function rand(){seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;}
        for(var row=0;row<STEP/ROW;row++) {
            var dz=z+row*ROW,start=path[row],end=path[row+1],cx=start[0],y=start[1]-21,dx=end[0]-cx,dy=end[1]-start[1];
            prism(a,cx-OVER_NEAR,y-10,dz,OVER_NEAR*2,8,ROW,DIRT,dx,dy,3);
            for(var side=-1;side<=1;side+=2) for(var j=0;j<5;j++) {
                var width=26,off=13+j*width,x=cx+(side<0?-off-width:off),kind=overBiome(dz+ROW/2,x+width/2+dx/2);
                var lake=(kind===PLAINS||kind===TAIGA) && j>0 && noise((x+width/2)/44,dz/49,59119)>.67;
                if(lake) {prism(a,x,y-2,dz,width,1.5,ROW,kind===TAIGA?ICE:WATER,dx,dy);continue;}
                var hill=3+Math.floor(noise((x+width/2)/45,dz/44,14779)*(j>1?7:3))*2;
                var top=y+hill, ground=overGround(kind);
                prism(a,x,y-2,dz,width,hill+2,ROW,ground,dx,dy);
                var bx=x+5+rand()*14,bz=dz+2+rand()*4;
                overworldDecor(a,kind,bx,top,bz,j,rand,dz);
            }
            if(row===2) {
                var cy=y+62+rand()*16,xx=cx+(rand()<.5?-1:1)*(76+rand()*95)-14.5;
                prism(a,xx,cy,dz,29,2.1,10,CLOUD);
                prism(a,xx+6,cy+.6,dz-3,18,2.2,15,CLOUD);
            }
        }
        return new Float32Array(a);
    }
    function releaseSections(keep) {
        Object.keys(cache).forEach(function(key) {
            if(keep[key]) return;
            cache[key].forEach(function(part){if(part.buf&&resource) resource.g.deleteBuffer(part.buf);});
        });
    }
    function reset(){ anchors.clear();observed.clear();profile=[];courseCameraRank=0;releaseSections({});cache=Object.create(null);last=null;portals=[];candidates=[];tunnels=[];nextPortalAt=80;previousBall=null;portalSide=1; }
    function shader(g, gl, type, src) {
        var sh=g.createShader(type); g.shaderSource(sh,src); g.compileShader(sh);
        if(!g.getShaderParameter(sh,gl.COMPILE_STATUS)){var err=g.getShaderInfoLog(sh);g.deleteShader(sh);throw Error(err);}
        return sh;
    }
    function init(h) {
        var g=h.g, gl=h.gl, prog=g.createProgram();
        var vs=shader(g,gl,gl.VERTEX_SHADER,VS), fs=shader(g,gl,gl.FRAGMENT_SHADER,FS);
        g.attachShader(prog,vs);g.attachShader(prog,fs);g.bindAttribLocation(prog,0,'aPos');g.bindAttribLocation(prog,1,'aFace');g.linkProgram(prog);
        g.deleteShader(vs);g.deleteShader(fs);
        if(!g.getProgramParameter(prog,gl.LINK_STATUS)) throw Error(g.getProgramInfoLog(prog));
        var r={gl:gl,g:g,prog:prog,vp:g.getUniformLocation(prog,'uVP'),time:g.getUniformLocation(prog,'uTime'),
            index:g.createBuffer(),indexQuads:0};
        r.vao=h.vaoMode==='gl2'?g.createVertexArray():h.vaoMode==='oes'?h.vaoExt.createVertexArrayOES():null;
        gl.canvas.addEventListener('webglcontextlost',function(){resource=null;cache=Object.create(null);},{once:true});
        return r;
    }
    function growIndices(g,gl,r,quads) {
        if(quads<=r.indexQuads) return;
        // Each strip is small enough for the same 16-bit indices on WebGL 1/2.
        var capacity=Math.ceil(quads/512)*512, indices=new Uint16Array(capacity*6);
        for(var i=0;i<capacity;i++) for(var j=0;j<6;j++) indices[i*6+j]=i*4+order[j];
        g.bufferData(gl.ELEMENT_ARRAY_BUFFER,indices,gl.STATIC_DRAW);
        r.indexQuads=capacity;
    }
    function frustum(vp) {
        // Extract world clip planes, then rotate their normals into the terrain
        // frame. These are the same six clip planes the GPU will use.
        var planes=[];
        for(var i=0;i<3;i++) for(var sign=-1;sign<=1;sign+=2) {
            var y=vp[7]+sign*vp[4+i],z=vp[11]+sign*vp[8+i];
            planes.push([vp[3]+sign*vp[i],(y+z)*R,(z-y)*R,vp[15]+sign*vp[12+i]]);
        }
        return planes;
    }
    function visible(bounds,planes) {
        if(!bounds) return true;
        for(var i=0;i<planes.length;i++) {
            var p=planes[i];
            if(p[0]*bounds[p[0]<0?0:3]+p[1]*bounds[p[1]<0?1:4]+p[2]*bounds[p[2]<0?2:5]+p[3] < 0) return false;
        }
        return true;
    }
    function packSections(parts) {
        var sections=[], section=null;
        for(var i=0;i<parts.length;i++) {
            var p=parts[i];p.quads=p.data.length/24;
            if(!section||section.quads+p.quads>16384) {
                section={parts:[],quads:0};sections.push(section);
            }
            section.parts.push(p);section.quads+=p.quads;
        }
        return sections;
    }
    function drawScenery(g,gl,r,sections,vp) {
        var planes=frustum(vp);
        var ranges=[];
        for(var i=0;i<sections.length;i++) {
            var section=sections[i], parts=section.parts, first=0,end=0;
            ranges.length=0;
            for(var j=0;j<parts.length;j++) {
                var p=parts[j];
                if(visible(p.bounds,planes)) end+=p.quads;
                else {
                    if(first!==end) ranges.push(first,end);
                    first=end+=p.quads;
                }
            }
            if(first!==end) ranges.push(first,end);
            if(!ranges.length) continue;
            if(!section.buf) {
                var data=new Float32Array(section.quads*24),offset=0;
                for(var k=0;k<parts.length;k++) {
                    var a=parts[k].data;data.set(a,offset);offset+=a.length;parts[k].data=null;
                }
                section.buf=g.createBuffer();g.bindBuffer(gl.ARRAY_BUFFER,section.buf);
                g.bufferData(gl.ARRAY_BUFFER,data,gl.STATIC_DRAW);
                uploadedVertices+=section.quads*6;
                // This buffer stays resident as the camera moves. Rebuild only
                // the chunks whose course profile actually changed.
            } else g.bindBuffer(gl.ARRAY_BUFFER,section.buf);
            g.vertexAttribPointer(0,3,gl.FLOAT,false,24,0);
            g.vertexAttribPointer(1,3,gl.FLOAT,false,24,12);
            growIndices(g,gl,r,section.quads);
            for(var f=0;f<ranges.length;f+=2) {
                var count=(ranges[f+1]-ranges[f])*6;
                g.drawElements(gl.TRIANGLES,count,gl.UNSIGNED_SHORT,ranges[f]*12);
                submitted+=count;batches++;
            }
        }
    }
    function onScene(h) {
        chunks=0;submitted=0;batches=0;uploadedVertices=0;
        var over=window.SlopeMod&&SlopeMod.overworldScene();
        if(!over && !(window.SlopeMod && SlopeMod.netherScene())) {if(anchors.size||last!==null) reset();return;}
        var ball=SlopeMod.ballPosition() || (window.SlopeCoins && SlopeCoins.ballPos()) || [5,10.5,-4];
        var vp=courseCameraRank?courseVP:perspective(h.vp)?h.vp:window.SlopeCoins&&SlopeCoins.camera();
        courseCameraRank=0;
        if(!vp) return;
        var gl=h.gl,g=h.g,r=resource;
        if(!r || r.gl!==gl) {releaseSections({});cache=Object.create(null);r=resource=init(h);}
        var along=(ball[2]-ball[1])*R, k=Math.floor(along/STEP), parts=[], fresh=Object.create(null);
        if(!over && !SlopeMod.netherFlight()) growPortals(along,SlopeMod.score());
        for(var p=k-BACK;p<=k+AHEAD;p++) {
            var path=[];
            for(var row=0;row<=STEP;row+=ROW) path.push(at(p*STEP+row));
            var here=over?[]:portals.filter(function(v){return Math.floor(v[0]/STEP)===p;});
            var id=(over?'O:':'N:')+p+':'+path.join(':')+'|'+here.join(';'), entry=cache[id];
            if(!entry) {
                var portalsHere=[];here.forEach(function(v){portalModel(portalsHere,v);});
                var detailed=over?buildOverworld(p,path):build(p,path);
                entry=[{data:detailed}];
                if(portalsHere.length) entry.push({data:new Float32Array(portalsHere)});
                entry=packSections(entry.concat(wings(p,path,over)));
            }
            fresh[id]=entry;
            for(var i=0;i<entry.length;i++) parts.push(entry[i]);
        }
        releaseSections(fresh);cache=fresh;
        var dm=g.getParameter(gl.DEPTH_WRITEMASK),df=g.getParameter(gl.DEPTH_FUNC);
        var old1=null;
        if(!r.vao) old1=[g.getVertexAttrib(1,gl.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING),g.getVertexAttrib(1,gl.VERTEX_ATTRIB_ARRAY_SIZE),g.getVertexAttrib(1,gl.VERTEX_ATTRIB_ARRAY_TYPE),g.getVertexAttrib(1,gl.VERTEX_ATTRIB_ARRAY_NORMALIZED),g.getVertexAttrib(1,gl.VERTEX_ATTRIB_ARRAY_STRIDE),g.getVertexAttribOffset(1,gl.VERTEX_ATTRIB_ARRAY_POINTER)];
        try {
            if(r.vao){if(h.vaoMode==='gl2')g.bindVertexArray(r.vao);else h.vaoExt.bindVertexArrayOES(r.vao);}
            g.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,r.index);
            g.useProgram(r.prog);g.uniformMatrix4fv(r.vp,false,vp);g.uniform1f(r.time,performance.now()/1000);
            g.enableVertexAttribArray(0);g.enableVertexAttribArray(1);
            g.enable(gl.DEPTH_TEST);g.depthFunc(gl.LEQUAL);g.depthMask(true);g.disable(gl.CULL_FACE);g.disable(gl.BLEND);g.disable(gl.SCISSOR_TEST);g.disable(gl.STENCIL_TEST);g.colorMask(true,true,true,true);
            drawScenery(g,gl,r,parts,vp);
            chunks=k+AHEAD-(k-BACK)+1; draws++; last=along;
        } finally {
            g.depthFunc(df);g.depthMask(dm);
            if(old1 && old1[0]){g.bindBuffer(gl.ARRAY_BUFFER,old1[0]);g.vertexAttribPointer(1,old1[1],old1[2],old1[3],old1[4],old1[5]);}
        }
    }
    if(window.SlopeShaders) SlopeShaders.onScene(onScene);
    window.SlopeNether={observe:observe,observeCamera:observeCamera,reset:reset,touchesPortal:touchesPortal,
        portals:function(){return portals.map(function(p){return p.slice();});}, trackDepth:function(p){
        return anchors.size ? (p[1]+p[2])*R-at((p[2]-p[1])*R)[1] : null;
    }, stats:function(){
        return {chunks:chunks,draws:draws,anchors:anchors.size,width:HALF*2,horizon:HORIZON,vertices:submitted,uploadedVertices:uploadedVertices,batches:batches,
            along:last, center:last===null?null:at(last),floor:last===null?null:at(last)[1]+FLOOR,
            ceiling:last===null?null:at(last)[1]+CEILING,
            biomes:last===null?[]:[-70,0,70].map(function(x){x+=at(last)[0];return SlopeMod.overworldScene()?overNames[overBiome(last,x)]:names[biome(last,x)];})};
    }};
})();
