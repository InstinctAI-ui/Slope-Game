/* Decorative world-space voxels. Unity still owns the track and collisions. */
(function () {
    'use strict';
    var ROW = 10, STEP = 60, HALF = 144, BACK = 1, AHEAD = 5, R = Math.SQRT1_2;
    var FLOOR = -25, SHELF = -10, ROOF = 29;
    var cache = Object.create(null), resource = null, chunks = 0, draws = 0, last = null;
    var anchors = new Map(), observed = new Set(), profile = [];
    var WASTES=0, CRIMSON=1, WARPED=2, BASALT=3, SOUL=4;
    var names = ['Nether Wastes', 'Crimson Forest', 'Warped Forest', 'Basalt Deltas', 'Soul Sand Valley'];
    var LAVA=5, GLOW=6, STEM=7, CRIMSON_CAP=8, WARPED_CAP=9, SOUL_FIRE=10, BONE=11, QUARTZ=12;
    // The same vertices carry surface lighting and a material slot. Fragment colors are
    // kept intact by marking the scene target's alpha, leaving Unity's red track grade alone.
    var VS = 'attribute vec3 aPos; attribute vec2 aFace; uniform mat4 uVP; varying vec3 vPos; varying vec2 vFace; void main(){vPos=aPos;vFace=aFace;gl_Position=uVP*vec4(aPos,1.);}';
    var FS = [
        'precision highp float; varying vec3 vPos; varying vec2 vFace; uniform float uTime;',
        'float hash(vec3 p){p=fract(p*vec3(.1031,.11369,.13787));p+=dot(p,p.yzx+19.19);return fract((p.x+p.y)*p.z);}',
        'void main(){',
        ' vec3 p=vec3(vPos.x,(vPos.y+vPos.z)*.70710678,(vPos.z-vPos.y)*.70710678), cell=floor(p*2.6+.005);',
        ' float h=hash(cell), broad=hash(floor(cell/3.)), blob=hash(floor(cell/9.));',
        ' float t=h*.26+broad*.42+blob*.32, mat=vFace.y;',
        ' vec3 low, high; float light=vFace.x, tag=1.;',
        ' if(mat<.5){low=vec3(.18,.067,.071);high=vec3(.67,.28,.22);}',
        ' else if(mat<1.5){low=vec3(.17,.025,.058);high=vec3(.61,.14,.22);}',
        ' else if(mat<2.5){low=vec3(.069,.13,.14);high=vec3(.24,.49,.43);}',
        ' else if(mat<3.5){low=vec3(.082,.078,.101);high=vec3(.36,.33,.39);t=mix(t,hash(floor(cell*vec3(.45,.12,.45))),.38);}',
        ' else if(mat<4.5){low=vec3(.135,.084,.105);high=vec3(.52,.34,.275);}',
        ' else if(mat<5.5){',
        '   vec3 q=floor(vec3(p.x+uTime*.36,0.,p.z+uTime*.18)*2.);',
        '   float f=hash(q)*.34+hash(floor(q/3.))*.41+hash(floor(q/7.))*.25;',
        '   t=max((1.-smoothstep(.034,.17,abs(f-.57)))*.75,f*.60);',
        '   low=vec3(.74,.18,.027);high=vec3(1.,.79,.16);light=.93;tag=2.;',
        ' } else if(mat<6.5){low=vec3(.61,.27,.08);high=vec3(1.,.78,.34);light=.97;tag=2.;}',
        ' else if(mat<7.5){low=vec3(.12,.052,.10);high=vec3(.48,.23,.27);t=mix(t,hash(vec3(cell.x,0.,cell.z)),.55);}',
        ' else if(mat<8.5){low=vec3(.34,.042,.10);high=vec3(.91,.25,.32);}',
        ' else if(mat<9.5){low=vec3(.055,.20,.19);high=vec3(.23,.74,.59);}',
        ' else if(mat<10.5){low=vec3(.058,.38,.53);high=vec3(.35,.97,1.);t=fract(t+uTime*.9);light=.95;tag=2.;}',
        ' else if(mat<11.5){low=vec3(.39,.29,.23);high=vec3(.85,.76,.58);}',
        ' else {low=vec3(.46,.34,.33);high=vec3(.89,.77,.72);}',
        ' gl_FragColor=vec4(mix(low,high,t)*light,tag/255.);',
        '}'
    ].join('\n');
    var faces = [[0,4,6,2,.73],[1,3,7,5,.77],[0,1,5,4,.54],[2,6,7,3,1],[0,2,3,1,.75],[4,5,7,6,.84]];
    var order = [0,1,2,0,2,3];
    function prism(a,x,y,z,w,h,d,kind,dx,dy) {
        dx=dx||0;dy=dy||0;
        for(var f=0;f<6;f++) for(var j=0;j<6;j++) {
            var i=faces[f][order[j]], tail=i&4, up=y+(i&2?h:0)+(tail?dy:0), s=z+(tail?d:0);
            // Rotate from track coordinates to world coordinates. All faces, including lava,
            // sit in the same 45-degree frame as the straight course without rotating gravity.
            a.push(x+(i&1?w:0)+(tail?dx:0),(up-s)*R,(up+s)*R,faces[f][4],kind);
        }
    }
    // Track draw origins come from Unity, not the ball, and still work with coins and ramps off.
    // Jump pieces can change the native course's elevation and sideways offset between laps.
    var laneOrigin={slope:5,tiltLeft:8.38,tiltRight:8.38,thin:0,thinNoJump:0,dogleg:0,jump:5,jumpGapMid:5,tunnelArc:5,tunnelArcLong:5,tunnelRoof:5};
    function observe(kind,m) {
        var ox=laneOrigin[kind];if(ox===undefined) return;
        var x=m[12]+m[0]*ox, y=m[13]+m[1]*ox, z=m[14]+m[2]*ox;
        var key=kind+':'+x.toFixed(2)+':'+y.toFixed(2)+':'+z.toFixed(2);
        if(observed.has(key)) return;
        observed.add(key);
        var along=(z-y)*R, row=Math.round(along*4), hint=[along,x,(y+z)*R,kind==='slope'?3:/^(tilt|thin|dogleg)/.test(kind)?2:1], old=anchors.get(row);
        if(!old || hint[3]>=old[3]) { anchors.set(row,hint); profile=[]; }
    }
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
    function biome(z,x) {
        // Alternating regions, with an oblique border and a few wider side pockets.
        var sector=Math.floor((z+22+x*.34+Math.sin(z*.018)*9)/72);
        var sequence=[WASTES,CRIMSON,WARPED,BASALT,SOUL];
        var ix=((sector%5)+5)%5, round=Math.floor(sector/5);
        return sequence[(ix+(round>0?scramble(round)%5:0))%5];
    }
    function build(k,path) {
        var a=[], z=k*STEP, seed=scramble(k+28987);
        function rand(){seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;}
        for(var row=0;row<STEP/ROW;row++) {
            var dz=z+row*ROW, start=path[row], end=path[row+1], cx=start[0], base=start[1];
            var dx=end[0]-cx, dy=end[1]-base, center=biome(dz+ROW/2,0);
            // A single closed rock bed, then a lower shelf directly below the lane. Both follow
            // the measured course center; neither touches Unity's lane/obstacle colliders.
            prism(a,cx-HALF,base+FLOOR-7,dz,HALF*2,7,ROW,center,dx,dy);
            prism(a,cx-14,base+SHELF-3,dz,28,3,ROW,center,dx,dy);
            prism(a,cx-13.75,base+FLOOR-.1,dz,27.5,SHELF-FLOOR-2.88,ROW,center,dx,dy);
            for(var dir=-1;dir<=1;dir+=2) {
                // One closed wall behind the sculpted near ledges. Shared endpoints
                // keep the far silhouette solid even when the course shifts or drops.
                var wallRock=biome(dz+ROW/2,dir*(HALF-2));
                prism(a,cx+(dir<0?-HALF:HALF-4),base+FLOOR-1,dz,4,ROOF-FLOOR+26,ROW,wallRock,dx,dy);
                for(var j=0;j<5;j++) {
                    var off=15+j*24, kind=biome(dz+ROW/2,dir*(off+12));
                    var x=cx+(dir<0?-off-24:off), foot=base+FLOOR, y=foot+Math.floor(rand()*4)*2;
                    var lake=(j===0||j===1||j===2)&&(kind===WASTES||kind===BASALT||rand()<.25)&&rand()<.70;
                    if(lake) {
                        prism(a,x+.35,foot+.22,dz+.015,23.3,.19,ROW-.03,LAVA,dx,dy);
                        y=foot;
                    } else {
                        if(y>foot) prism(a,x,foot,dz,24,y-foot,ROW,kind,dx,dy);
                    }
                    if(j===4) {
                        var wall=17+Math.floor(rand()*6)*6;
                        prism(a,x+(dir>0?11:0),y,dz,13,wall,ROW,kind,dx,dy);
                    }
                    if((j===0&&lake)||rand()<.32) continue;
                    var xx=x+3+rand()*9, zz=dz+rand()*3, w=4+rand()*4;
                    if(kind===CRIMSON||kind===WARPED) {
                        var trunk=9+Math.floor(rand()*11), cap=kind===CRIMSON?CRIMSON_CAP:WARPED_CAP;
                        prism(a,xx,y,zz,2.2,trunk,2.3,kind===CRIMSON?STEM:WARPED);
                        prism(a,xx-3,y+trunk-3,zz-2,8,4.6,6.7,cap);
                        prism(a,xx-1.6,y+trunk+1.6,zz-1,5,1.8,4.9,cap);
                        if(rand()>.62) prism(a,xx+2,y+trunk-4.25,zz+.45,1.4,1.5,1.6,GLOW);
                        if(rand()>.45) prism(a,xx-5,y,zz+1,1.7,2,2.3,cap);
                    } else if(kind===BASALT) {
                        for(var col=0;col<4;col++) {
                            var tall=9+Math.floor(rand()*11)*2;
                            prism(a,xx+col*2.3,y,zz+(col%2)*2,2.25,tall,3.8,BASALT);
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
            }
            // Broken overhangs and hanging clusters, high and far enough out to open up side views.
            for(var band=-2;band<=2;band++) {
                if (rand()<.27) continue;
                var left=band*49-24.5, rock=biome(dz+ROW/2,left+24.5), ry=base+ROOF+Math.floor(rand()*5)*3;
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
    function reset(){ anchors.clear();observed.clear();profile=[];cache=Object.create(null);last=null;if(resource) resource.key=''; }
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
        var r={gl:gl,prog:prog,vp:g.getUniformLocation(prog,'uVP'),time:g.getUniformLocation(prog,'uTime'),buf:g.createBuffer(),key:''};
        r.vao=h.vaoMode==='gl2'?g.createVertexArray():h.vaoMode==='oes'?h.vaoExt.createVertexArrayOES():null;
        gl.canvas.addEventListener('webglcontextlost',function(){resource=null;},{once:true});
        return r;
    }
    function onScene(h) {
        chunks=0;
        if(!window.SlopeMod || !SlopeMod.netherScene()) {if(anchors.size||last) reset();return;}
        var ball=SlopeMod.track().pos || (window.SlopeCoins && SlopeCoins.ballPos()) || [5,10.5,-4];
        var vp=h.vp && Math.abs(h.vp[11])+Math.abs(h.vp[7])>.01 ? h.vp : window.SlopeCoins && SlopeCoins.camera();
        if(!vp) return;
        var gl=h.gl,g=h.g,r=resource;
        if(!r || r.gl!==gl) r=resource=init(h);
        var along=(ball[2]-ball[1])*R, k=Math.floor(along/STEP), arrays=[], total=0, fresh=Object.create(null), keys=[];
        for(var p=k-BACK;p<=k+AHEAD;p++) {
            var path=[];
            for(var row=0;row<=STEP/ROW;row++) path.push(at(p*STEP+row*ROW));
            var id=p+':'+path.join(':'), data=cache[id] || build(p,path);
            fresh[id]=data;keys.push(id);arrays.push(data);total+=data.length;
        }
        cache=fresh;
        var key=keys.join('|'), dm=g.getParameter(gl.DEPTH_WRITEMASK),df=g.getParameter(gl.DEPTH_FUNC);
        var old1=null;
        if(!r.vao) old1=[g.getVertexAttrib(1,gl.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING),g.getVertexAttrib(1,gl.VERTEX_ATTRIB_ARRAY_SIZE),g.getVertexAttrib(1,gl.VERTEX_ATTRIB_ARRAY_TYPE),g.getVertexAttrib(1,gl.VERTEX_ATTRIB_ARRAY_NORMALIZED),g.getVertexAttrib(1,gl.VERTEX_ATTRIB_ARRAY_STRIDE),g.getVertexAttribOffset(1,gl.VERTEX_ATTRIB_ARRAY_POINTER)];
        try {
            if(r.vao){if(h.vaoMode==='gl2')g.bindVertexArray(r.vao);else h.vaoExt.bindVertexArrayOES(r.vao);}
            g.bindBuffer(gl.ARRAY_BUFFER,r.buf);
            if(r.key!==key){
                var batch=new Float32Array(total),offset=0;
                arrays.forEach(function(data){batch.set(data,offset);offset+=data.length;});
                g.bufferData(gl.ARRAY_BUFFER,batch,gl.STATIC_DRAW);r.key=key;r.count=total/5;
            }
            g.useProgram(r.prog);g.uniformMatrix4fv(r.vp,false,vp);g.uniform1f(r.time,performance.now()/1000);
            g.enableVertexAttribArray(0);g.vertexAttribPointer(0,3,gl.FLOAT,false,20,0);
            g.enableVertexAttribArray(1);g.vertexAttribPointer(1,2,gl.FLOAT,false,20,12);
            g.enable(gl.DEPTH_TEST);g.depthFunc(gl.LEQUAL);g.depthMask(true);g.disable(gl.CULL_FACE);g.disable(gl.BLEND);g.disable(gl.SCISSOR_TEST);g.disable(gl.STENCIL_TEST);g.colorMask(true,true,true,true);
            g.drawArrays(gl.TRIANGLES,0,r.count); chunks=arrays.length; draws++; last=along;
        } finally {
            g.depthFunc(df);g.depthMask(dm);
            if(old1 && old1[0]){g.bindBuffer(gl.ARRAY_BUFFER,old1[0]);g.vertexAttribPointer(1,old1[1],old1[2],old1[3],old1[4],old1[5]);}
        }
    }
    if(window.SlopeShaders) SlopeShaders.onScene(onScene);
    window.SlopeNether={observe:observe, trackDepth:function(p){
        return anchors.size ? (p[1]+p[2])*R-at((p[2]-p[1])*R)[1] : null;
    }, stats:function(){
        return {chunks:chunks,draws:draws,anchors:anchors.size,width:HALF*2,vertices:resource&&resource.count||0,
            along:last, center:last===null?null:at(last),floor:last===null?null:at(last)[1]+FLOOR,
            biomes:last===null?[]:[-70,0,70].map(function(x){return names[biome(last,x)];})};
    }};
})();
