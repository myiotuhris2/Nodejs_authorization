const User=require('../models/user')
exports.getLogin = (req, res, next) => {
    // console.log(req.get('Cookie'))
    // const isLoggedIn=req.get('Cookie').split(';')[0].trim().split('=')[1]
    // console.log(isLoggedIn)
    console.log(req.session.isLoggedIn)//true for all requests
      res.render('auth/login', {
    path: '/login',
    pageTitle: 'Login',
    isAuthenticated:req.session.isLoggedIn
  });

};

exports.postLogin = (req, res, next) => {
      //req.isLoggedIn=true;//the momemnt we redirect(send response) this request is dead and a new request is created so cannot access in get calls. all request originating from same ip address are treated as independent
     //res.setHeader('Set-Cookie','loggedIn=true')
    User.findById("6a2fa43184a464fc29f0a219").then(user=>{
        req.session.user=user;//mongoose model with all methods available
        req.session.isLoggedIn=true
        req.session.save(err=>{//to ensure session is saved before redirect
          console.log(err)
        res.redirect('/');
        })
    }).catch(err=>console.log(err))

};

exports.postLogout = (req, res, next) => {
    req.session.destroy(err=>{
        console.log(err)
        res.redirect('/');
    })

};